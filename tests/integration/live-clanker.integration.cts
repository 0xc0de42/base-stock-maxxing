#!/usr/bin/env node
import { stringValue } from "../helpers/assert-values.cts";
("use strict");
// Local test only. Production Fusion contracts + real v4 inventory custody;
// native launch pricing and acquired output are explicitly Clanker mocks.
import assert = require("node:assert/strict");
import path = require("node:path");
import { createRequire } from "node:module";
const frontend = path.resolve(__dirname, "../../frontend");
const contractRoot = path.resolve(
  process.env.FUSION_CONTRACTS_DIR || path.join(frontend, "..", "contracts"),
);
const frontendRequire = createRequire(path.join(frontend, "package.json"));
const contractRequire = createRequire(path.join(contractRoot, "package.json"));
process.chdir(contractRoot);
const hre = contractRequire("hardhat");
const { ethers } = hre;
const W = 10n ** 18n,
  Q = 10n ** 6n;

async function main() {
  assert.equal(
    hre.network.name,
    "hardhat",
    "This integration test only runs on the in-process Hardhat network; unset HARDHAT_NETWORK.",
  );
  assert.equal(
    (await ethers.provider.getNetwork()).chainId,
    31337n,
    "This integration test requires the local chain 31337.",
  );
  await hre.run("compile");
  const output = await frontendRequire("esbuild").build({
    entryPoints: [
      "backend.ts",
      "venues/clanker.ts",
      "venues/clanker-protocol.ts",
    ].map((p) => path.join(frontend, "src/fusion/live", p)),
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    outdir: "/unused-clanker-integration",
    external: ["ethers"],
  });
  function load(name: string) {
    const Module = require("node:module"),
      m = new Module(path.join(frontend, `${name}.test.cjs`));
    m.filename = path.join(frontend, `${name}.test.cjs`);
    m.paths = Module._nodeModulePaths(frontend);
    m._compile(
      output.outputFiles.find((f: { path: string }) =>
        f.path.endsWith(`/${name}.js`),
      ).text,
      m.filename,
    );
    return m.exports;
  }
  const { LiveBackend } = load("backend"),
    { clankerVenue, readClankerEscrowRevenue, resolveClankerAssetRoute } =
      load("clanker"),
    protocol = load("clanker-protocol");
  const { buildPlan } = frontendRequire(
    "./src/fusion/live/server/clanker-planner.cjs",
  );
  const abis = frontendRequire(
    "./src/fusion/live/server/clanker-planner-abis.json",
  );
  const [owner] = await ethers.getSigners();
  async function deploy(name: string, ...args: unknown[]) {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  const managerArtifact = contractRequire(
    "@uniswap/v4-core/out/PoolManager.sol/PoolManager.json",
  );
  const manager = await new ethers.ContractFactory(
    managerArtifact.abi,
    managerArtifact.bytecode.object,
    owner,
  ).deploy(owner.address);
  await manager.waitForDeployment();
  const v3Artifact = contractRequire("./test/fixtures/UniswapV3Factory.json");
  const v3 = await new ethers.ContractFactory(
    v3Artifact.abi,
    v3Artifact.bytecode,
    owner,
  ).deploy();
  await v3.waitForDeployment();
  const quote = await deploy("ClankerQuoteMock");
  const escrow = await deploy("ClankerFeeEscrowMock", manager.target),
    hook = await deploy("ClankerHookMock", manager.target, escrow.target);
  const buyer = await deploy(
    "ClankerBuyAdapterMock",
    manager.target,
    hook.target,
  );
  const native = await deploy(
    "ClankerNativeFactoryMock",
    manager.target,
    hook.target,
    buyer.target,
    quote.target,
  );
  await hook.wire(native.target, buyer.target);
  await escrow.setHook(hook.target);
  await buyer.setFactory(native.target);
  await native.setNativeLaunchFee(1_000_000_000_000n);
  const adapter = await deploy(
      "FusionClankerAdapter",
      native.target,
      buyer.target,
    ),
    inventory = await deploy("FusionInventory", manager.target);
  const executor = await deploy("V4Executor", manager.target, [hook.target]),
    guard = await deploy("V3TwapGuard", v3.target, 3000);
  const cap = await native.launchSupply();
  const implementation = await deploy(
    "FusionVault",
    quote.target,
    cap,
    adapter.target,
    executor.target,
    guard.target,
    inventory.target,
  );
  const factory = await deploy("FusionClankerFactory", implementation.target),
    receipt = await factory.deploymentTransaction().wait();
  const manifest = {
    schemaVersion: 1,
    venue: "clanker" as const,
    chainId: 31337,
    deploymentBlock: receipt.blockNumber,
    maxSupply: cap.toString(),
    settlementToken: quote.target,
    contracts: {
      factory: factory.target,
      implementation: implementation.target,
      adapter: adapter.target,
      executor: executor.target,
      guard: guard.target,
      inventory: inventory.target,
    },
    native: {
      factory: native.target,
      hook: hook.target,
      escrow: escrow.target,
      manager: manager.target,
      buyAdapter: buyer.target,
    },
  };
  await quote.mint(owner.address, 10_000n * Q);
  const draft = {
    name: "Frontend native Clanker",
    symbol: "FNC",
    metadataURI: "ipfs://final-native-integration",
    seedShares: 200_000n * W,
    minCreatorShares: 100_000n * W,
    quoteBudget: 1_000n * Q,
    basket: { assets: [quote.target], amounts: [1000n * Q], routes: [[]] },
    revenue: {
      denominator: 10000,
      accumulation: 0,
      retirement: 0,
      minStrategyQuote: 0n,
    },
    mode: "inKind",
    venueOptions: {
      buyTaxRate: 2_000_000n,
      sellTaxRate: 3_000_000n,
      dividendAllocationShare: 40_000_000n,
      minimumDividendHolding: W,
      antiSnipeEnabled: false,
      metadataEditable: false,
      miningStartNonce: "0",
    },
  };
  // Exercise the actual JSON protocol, imported native planner and browser
  // revalidation without an HTTP listener or a production RPC connection.
  const originalFetch = global.fetch;
  let raw:
    | {
        unsignedTransaction: { data: string; value: bigint };
        prediction: { token: string; saltAttempts: number };
      }
    | undefined;
  global.fetch = async (url, init) => {
    assert.equal(url, "/api/clanker/prepare");
    assert.equal(init!.method, "POST");
    const parsed = protocol.parseClankerPrepareRequest(
      JSON.parse(stringValue(init?.body)),
      manifest,
    );
    raw = await buildPlan({
      provider: ethers.provider,
      manifest,
      config: parsed.config,
      artifactLoader: async (name: string | number) => ({ abi: abis[name] }),
    });
    return new Response(
      protocol.clankerJson({
        schemaVersion: 1,
        plan: protocol.nativePlanFromClankerPlanner(raw, manifest, parsed),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const backend = new LiveBackend(
      manifest,
      ethers.provider,
      async () => owner,
      clankerVenue,
    );
    // Bootstrap a real registered share through the fixture factory, then exercise the
    // supported launch path with that share as collateral and USDC as funding.
    const bootstrap = { ...draft, name: "Bootstrap", symbol: "BOOT" };
    await clankerVenue.prepareLaunch(
      { provider: ethers.provider, manifest, account: owner.address },
      bootstrap,
    );
    await quote.approve(factory.target, 2000n * Q);
    await (
      await owner.sendTransaction({
        to: factory.target,
        data: raw!.unsignedTransaction.data,
        value: raw!.unsignedTransaction.value,
      })
    ).wait();
    const collateral = raw!.prediction.token;
    draft.basket = { assets: [collateral], amounts: [1000n * W], routes: [[]] };
    let plan = await backend.prepareLaunch(owner.address, draft);
    assert.equal(plan.simulation, "needs-approval");
    assert.equal(plan.approvals.length, 2);
    const funding = plan.approvals.find(
      (a: { token: { address: string } }) => a.token.address === quote.target,
    );
    assert.equal(funding.token.decimals, 6);
    assert.equal(funding.amount, 1000n * Q);
    assert.equal(
      plan.transaction.data,
      raw!.unsignedTransaction.data,
      "Common engine must reconstruct exactly the complete reviewed native plan",
    );
    assert.equal(plan.transaction.value, 1_000_000_000_000n);
    assert.match(plan.nativePlan.predictedToken.toLowerCase(), /cccc$/);
    await backend.approve(plan);
    assert.equal(
      await factory.isVault(plan.nativePlan.predictedVault),
      false,
      "Approvals cannot create a portfolio",
    );
    const fixed = { ...draft, salt: plan.nativePlan.launchConfig.salt };
    const settlementOnly = await backend.prepareLaunch(owner.address, {
      ...fixed,
      basket: bootstrap.basket,
    });
    assert.deepEqual(
      settlementOnly.draft.basket.routes,
      [[]],
      "Settlement collateral needs no swap route",
    );
    const unrelated = await deploy("ClankerQuoteMock");
    await assert.rejects(
      () =>
        backend.prepareLaunch(owner.address, {
          ...fixed,
          basket: { assets: [unrelated.target], amounts: [Q], routes: [[]] },
        }),
      /Neither a registered Fusion token nor a Clanker V5 launch/,
    );
    await assert.rejects(
      () =>
        backend.prepareLaunch(owner.address, {
          ...fixed,
          mode: "withQuote",
          maxQuote: 2000n * Q,
        }),
      /No (reviewed )?settlement swap route|missing route|requires.*route/i,
    );
    plan = await backend.prepareLaunch(owner.address, fixed);
    assert.equal(plan.simulation, "passed");
    assert.equal(
      raw!.prediction.saltAttempts,
      0,
      "Approval refresh validates the same identity without re-mining",
    );
    assert.equal(plan.transaction.data, raw!.unsignedTransaction.data);
    const options = ethers.AbiCoder.defaultAbiCoder().decode(
      [protocol.CLANKER_OPTIONS_TYPE],
      plan.nativePlan.launchConfig.protocolData,
    )[0];
    assert.equal(options.expectedConfigVersion, await native.configVersion());
    assert.equal(
      options.expectedQuoteRevision,
      await native.quoteRevision(quote.target),
    );
    await native.setConfigVersion(2);
    await assert.rejects(
      () => backend.executeLaunch(plan),
      /simulat|revert|configuration|changed/i,
    );
    await native.setConfigVersion(1);
    await native.setAcquired(800_000n * W);
    const underbought = await backend.prepareLaunch(owner.address, fixed);
    assert.equal(
      underbought.simulation,
      "blocked",
      "A nominal quote budget cannot substitute for sufficient acquired native inventory",
    );
    await native.setAcquired(900_000n * W);
    plan = await backend.prepareLaunch(owner.address, fixed);
    assert.equal(plan.simulation, "passed");
    const result = await backend.executeLaunch(plan);
    assert.equal(result.createdVault, plan.nativePlan.predictedVault);
    assert.equal(result.createdToken, plan.nativePlan.predictedToken);
    const vault = await ethers.getContractAt(
        "FusionVault",
        result.createdVault,
      ),
      token = await ethers.getContractAt(
        "ClankerTokenMock",
        result.createdToken,
      );
    assert.equal(await vault.inventory(), cap - draft.seedShares);
    assert.equal(await vault.outstandingSupply(), draft.seedShares);
    assert.equal(await vault.collateralBalance(collateral), 1000n * W);
    assert.equal(await token.balanceOf(owner.address), 100_000n * W);
    assert.equal(
      await manager.balanceOf(inventory.target, BigInt(token.target)),
      cap - draft.seedShares,
    );
    assert.equal(
      await resolveClankerAssetRoute(ethers.provider, manifest, token.target),
      null,
      "The native mock registry cannot fabricate an initialized real V4 trading pool",
    );
    await quote.mint(escrow.target, 100n * Q);
    await escrow.credit(vault.target, quote.target, 100n * Q);
    assert.equal(
      await readClankerEscrowRevenue(
        { provider: ethers.provider, manifest, account: owner.address },
        token.target,
      ),
      100n * Q,
    );
    const collect = await backend.prepareAction(owner.address, {
      kind: "claimRevenue",
      vault: vault.target,
    });
    assert.equal(collect.simulation, "passed");
    await backend.execute(collect);
    assert.equal(await vault.creatorCredit(), 100n * Q);
    console.log(
      "PASS Clanker frontend/native integration: exact finalized JSON plan, same creator-bound salt after approval, six-decimal reserve budget and registered Fusion share collateral, real production calldata reconstruction, pinned-policy stale rejection, underbought inventory failure, successful launch, real PoolManager custody and native escrow collection. Native trade pricing/output is mocked.",
    );
  } finally {
    global.fetch = originalFetch;
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
