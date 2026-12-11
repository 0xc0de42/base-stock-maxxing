#!/usr/bin/env node
import type {
  VenueContext,
  LaunchDraft,
} from "../../frontend/src/fusion/live/types.ts";
("use strict");
// Local Hardhat only. Production common contracts + official PoolManager;
// explicitly mocked native creation. No public RPC and no private keys.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const frontend = path.resolve(__dirname, "../../frontend");
const contractRoot = path.resolve(
  process.env.FUSION_CONTRACTS_DIR || path.join(frontend, "..", "contracts"),
);
const frontendRequire = createRequire(path.join(frontend, "package.json"));
const contractRequire = createRequire(path.join(contractRoot, "package.json"));
const venue =
  process.env.FUSION_TEST_VENUE ||
  contractRequire("./package.json").fusionVenue ||
  "clanker";
assert(["bankr", "clanker"].includes(venue), "Unknown isolated contract venue");
process.chdir(contractRoot);
const hre = contractRequire("hardhat");
const { ethers, network } = hre;
const W = 10n ** 18n,
  Q = 10n ** 6n,
  CAP = 10000n * W;
async function main() {
  // This runner sends transactions to test deployments. Reject public networks
  // before compilation/deployment, even if a user sets HARDHAT_NETWORK.
  assert(
    ["hardhat", "localhost"].includes(network.name),
    "Only hardhat or localhost test networks are permitted",
  );
  if (network.name === "localhost") {
    const endpoint = new URL(network.config.url);
    assert(
      ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname),
      "External RPC endpoints are forbidden",
    );
    assert(
      ["http:", "https:"].includes(endpoint.protocol),
      "Unsupported local RPC protocol",
    );
  }
  await hre.run("compile");
  const bundled = await frontendRequire("esbuild").build({
    entryPoints: ["backend", "units", "valuation", "h0", "basketAndPool", "quickBuy"].map(
      (name) => path.join(frontend, "src/fusion/live", `${name}.ts`),
    ),
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    outdir: "unused",
    external: ["ethers"],
  });
  function moduleFrom(output: { text: string }) {
    const Module = require("node:module");
    const m = new Module(path.join(frontend, "live-test.cjs"));
    m.filename = path.join(frontend, "live-test.cjs");
    m.paths = Module._nodeModulePaths(frontend);
    m._compile(output.text, m.filename);
    return m.exports;
  }
  const engine = moduleFrom(
      bundled.outputFiles.find((x: { path: string }) =>
        x.path.endsWith("backend.js"),
      ),
    ),
    units = moduleFrom(
      bundled.outputFiles.find((x: { path: string }) =>
        x.path.endsWith("units.js"),
      ),
    );
  const valuation = moduleFrom(
    bundled.outputFiles.find((x: { path: string }) =>
      x.path.endsWith("valuation.js"),
    ),
  );
  assert.equal(units.parseTokenAmount("123.456789", 6), 123456789n);
  assert.equal(units.formatTokenAmount(123456789n, 6), "123.456789");
  assert.throws(() => units.parseTokenAmount("0.0000001", 6), /decimal places/);
  const source = fs.readFileSync(
    path.join(frontend, "test/fixtures/LiveIntegrationHarness.sol"),
    "utf8",
  );
  const input = {
    language: "Solidity",
    sources: { "LiveIntegrationHarness.sol": { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: "cancun",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(
    contractRequire("solc").compile(JSON.stringify(input), {
      import: (p: string) => {
        try {
          return {
            contents: fs.readFileSync(
              p.startsWith("fusion/")
                ? path.join(contractRoot, "contracts", p.slice(7))
                : path.join(contractRoot, "node_modules", p),
              "utf8",
            ),
          };
        } catch {
          return { error: `missing ${p}` };
        }
      },
    }),
  );
  const errors = (output.errors || []).filter(
    (x: { severity: string }) => x.severity === "error",
  );
  assert.equal(
    errors.length,
    0,
    errors
      .map((x: { formattedMessage: string }) => x.formattedMessage)
      .join("\n"),
  );
  // Keep the first HTTP RPC after synchronous solc compilation: blocking the
  // event loop while an idle pooled socket expires can make Undici reuse it.
  assert.equal(
    (await ethers.provider.getNetwork()).chainId,
    31337n,
    "Only local chain 31337 is permitted",
  );
  const [owner, user, other] = await ethers.getSigners();
  let activeSigner = user;
  async function deploy(name: string, ...args: (number | bigint | never[])[]) {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  async function fixture(
    name: string,
    ...args: (string | number | undefined)[]
  ) {
    const a = output.contracts["LiveIntegrationHarness.sol"][name];
    const c = await new ethers.ContractFactory(
      a.abi,
      "0x" + a.evm.bytecode.object,
      owner,
    ).deploy(...args);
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
  const quote = await fixture("LiveIntegrationToken", "USDC", 6),
    asset = await fixture("LiveIntegrationToken", "BASKET", 6);
  const native = await fixture(
    venue === "clanker"
      ? "LiveIntegrationClankerAdapter"
      : "LiveIntegrationBankrAdapter",
    manager.target,
  );
  const custody = await deploy("FusionInventory", manager.target),
    executor = await deploy("V4Executor", manager.target, []);
  const missing = await fixture("LiveMissingV3"),
    guard = await deploy("V3TwapGuard", missing.target, 3000);
  const implementation = await deploy(
    "FusionVault",
    quote.target,
    CAP,
    native.target,
    executor.target,
    guard.target,
    custody.target,
  );
  const factory = await deploy("FusionFactory", implementation.target);
  const receipt = await factory.deploymentTransaction().wait();
  for (const t of [quote, asset]) {
    await t.mint(owner.address, 10n ** 27n);
    await t.mint(user.address, 10n ** 27n);
    await t.approve(native.target, ethers.MaxUint256);
    await t.approve(factory.target, ethers.MaxUint256);
  }
  await native.initializeAndProvide(quote.target, asset.target, 10n ** 14n);
  const pathKey = await native.key(quote.target, asset.target);
  const key = {
    currency0: pathKey.currency0,
    currency1: pathKey.currency1,
    fee: Number(pathKey.fee),
    tickSpacing: Number(pathKey.tickSpacing),
    hooks: pathKey.hooks,
  };
  const assetRows = [
    { address: quote.target, amount: 1000n * Q, route: [] },
    { address: asset.target, amount: 1000n * Q, route: [key] },
  ].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  const basket = {
    assets: assetRows.map((x) => x.address),
    amounts: assetRows.map((x) => x.amount),
    routes: assetRows.map((x) => x.route),
  };
  const revenue = {
    denominator: 10000,
    accumulation: 4000,
    retirement: 2000,
    minStrategyQuote: 1n,
  };
  const config = {
    name: "Live test",
    symbol: "LIVE",
    metadataURI: "ipfs://test",
    salt: ethers.id("engine integration"),
    maxSupply: CAP,
    seedShares: 1000n * W,
    minCreatorShares: 900n * W,
    quoteBudget: 100n * W,
    deadline: BigInt(
      (await ethers.provider.getBlock("latest")).timestamp + 1800,
    ),
    protocolData: ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256"],
      [100n * W],
    ),
  };
  const vaultAddress = await factory.predictVault(owner.address, config.salt);
  await factory.createVaultInKind(basket, config, revenue);
  const vault = await ethers.getContractAt("FusionVault", vaultAddress);
  const token = new ethers.Contract(
    await vault.token(),
    output.contracts["LiveIntegrationHarness.sol"].LiveIntegrationToken.abi,
    owner,
  );
  const manifest = {
    schemaVersion: 1,
    venue,
    ...(venue === "bankr" ? { launchpadId: "0" } : {}),
    chainId: 31337,
    settlementToken: quote.target,
    maxSupply: CAP.toString(),
    deploymentBlock: receipt.blockNumber,
    contracts: {
      factory: factory.target,
      implementation: implementation.target,
      adapter: native.target,
      executor: executor.target,
      guard: guard.target,
      inventory: custody.target,
    },
    native: { poolManager: manager.target },
    assets: [
      {
        address: asset.target,
        routes: [key],
        label: "Local fixture basket asset",
        exactTransferReviewed: true,
      },
    ],
  };
  const backend = new engine.LiveBackend(
    manifest,
    ethers.provider,
    async () => activeSigner,
  );
  const initial = await backend.load(user.address);
  assert.equal(initial.quote.decimals, 6);
  assert.equal(initial.markets.length, 1);
  assert.equal(initial.markets[0].vault, vaultAddress);
  assert.equal(initial.markets[0].userShares, 0n);
  const quoteBefore = await quote.balanceOf(user.address);
  let p = await backend.prepareAction(user.address, {
    kind: "depositQuote",
    vault: vaultAddress,
    shares: 10n * W,
    maxQuote: 25n * Q,
  });
  assert.equal(p.simulation, "needs-approval");
  assert.equal(p.approvals[0].amount, 25n * Q);
  await assert.rejects(() => backend.execute(p), /not executable/);
  await backend.approve(p);
  assert.equal(
    await token.balanceOf(user.address),
    0n,
    "approval must not issue shares",
  );
  assert.equal(
    await quote.balanceOf(user.address),
    quoteBefore,
    "approval must not transfer quote",
  );
  await assert.rejects(() => backend.execute(p), /unknown/);
  p = await backend.prepareAction(user.address, {
    kind: "depositQuote",
    vault: vaultAddress,
    shares: 10n * W,
    maxQuote: 25n * Q,
  });
  assert.equal(p.simulation, "passed");
  assert(
    p.preview.expectedQuote > 20n * Q && p.preview.expectedQuote < 25n * Q,
    "actual v4 fee included",
  );
  const forged = structuredClone(p);
  forged.transaction.to = other.address;
  await assert.rejects(() => backend.execute(forged), /changed/);
  activeSigner = other;
  await assert.rejects(() => backend.execute(p), /account or chain changed/);
  activeSigner = user;
  const issued = await backend.execute(p);
  assert(issued.hash.startsWith("0x"));
  assert.equal(await token.balanceOf(user.address), 10n * W);
  assert.equal(
    quoteBefore - (await quote.balanceOf(user.address)),
    p.preview.expectedQuote,
  );
  assert.equal(
    (await backend.load(user.address)).markets[0].outstanding,
    1010n * W,
  );
  let exit = await backend.quoteAction(
    user.address,
    { kind: "redeemQuote", vault: vaultAddress, shares: 5n * W, minQuote: 0n },
    100,
  );
  assert.equal(exit.simulation, "needs-approval");
  assert.equal(exit.quoteOnly, true);
  await backend.approve(exit);
  exit = await backend.quoteAction(
    user.address,
    { kind: "redeemQuote", vault: vaultAddress, shares: 5n * W, minQuote: 0n },
    100,
  );
  assert.equal(exit.simulation, "passed");
  assert.equal(exit.quoteOnly, false);
  assert(exit.request.minQuote > 0n);
  await backend.execute(exit);
  assert.equal(await token.balanceOf(user.address), 5n * W);
  const { prepareBasketAndPoolAction } = moduleFrom(
    bundled.outputFiles.find((x: { path: string }) =>
      x.path.endsWith("basketAndPool.js"),
    ),
  );
  const prepareDetail = (kind: string, input: string, slip = "1.25") =>
    prepareBasketAndPoolAction(
      backend,
      user.address,
      initial.markets[0],
      initial.quote,
      kind,
      input,
      slip,
    );
  assert.throws(() => prepareDetail("poolBuy", "0.0000001"), /decimal places/);
  assert.throws(() => prepareDetail("poolSell", "1", "20.01"), /slippage/i);
  async function reviewDetail(kind: string, input: string) {
    const first = await prepareDetail(kind, input);
    assert.equal(first.simulation, "needs-approval");
    const sharesBefore = await token.balanceOf(user.address);
    await backend.approve(first);
    assert.equal(await token.balanceOf(user.address), sharesBefore);
    await assert.rejects(() => backend.execute(first), /unknown/);
    const reviewed = await prepareDetail(kind, input);
    assert.equal(reviewed.simulation, "passed");
    return reviewed;
  }
  const buy = await reviewDetail("poolBuy", "1");
  assert.equal(buy.request.amountIn, Q);
  assert.equal(
    buy.request.minOut,
    (buy.preview.expectedShares * 9875n) / 10000n,
  );
  const old = await token.balanceOf(user.address);
  await backend.execute(buy);
  assert.equal(
    (await token.balanceOf(user.address)) - old,
    buy.preview.expectedShares,
  );
  const sell = await reviewDetail(
    "poolSell",
    units.formatTokenAmount(buy.preview.expectedShares, 18),
  );
  assert.equal(sell.request.amountIn, buy.preview.expectedShares);
  assert.equal(
    sell.request.minOut,
    (sell.preview.expectedQuote * 9875n) / 10000n,
  );
  const cashBefore = await quote.balanceOf(user.address);
  await backend.execute(sell);
  assert.equal(await token.balanceOf(user.address), old);
  assert.equal(
    (await quote.balanceOf(user.address)) - cashBefore,
    sell.preview.expectedQuote,
  );
  const beforeBasket = await backend.loadMarket(vaultAddress, user.address);
  const mint = await reviewDetail("depositInKind", "1.25");
  assert.deepEqual(mint.request.caps, mint.preview.collateral);
  assert.equal(mint.request.maxStrategyQuote, mint.preview.strategyQuote);
  await backend.execute(mint);
  const minted = await backend.loadMarket(vaultAddress, user.address);
  assert.equal(minted.userShares - beforeBasket.userShares, (125n * W) / 100n);
  assert.equal(
    minted.outstanding - beforeBasket.outstanding,
    mint.request.shares,
  );
  assert.deepEqual(
    minted.collateral.map(
      (v: number, i: string | number) => v - beforeBasket.collateral[i],
    ),
    mint.request.caps,
  );
  const redeem = await reviewDetail("redeemInKind", "1.25");
  assert.deepEqual(redeem.request.minima, redeem.preview.collateral);
  await backend.execute(redeem);
  const redeemed = await backend.loadMarket(vaultAddress, user.address);
  assert.equal(redeemed.userShares, beforeBasket.userShares);
  assert.equal(redeemed.outstanding, beforeBasket.outstanding);
  assert.deepEqual(
    minted.collateral.map(
      (v: number, i: string | number) => v - redeemed.collateral[i],
    ),
    redeem.request.minima,
  );
  console.log(
    "PASS original basket and pool adapter: four confirmed actions on local Hardhat fixture.",
  );
  // Independent Solidity StateLibrary reads check the display-only sparse
  // extsload decoder against the actual official PoolManager after swaps.
  const spotBlock = await ethers.provider.getBlock("latest");
  const reference = {
    number: spotBlock.number,
    hash: spotBlock.hash,
    timestamp: spotBlock.timestamp,
  };
  const spotKeys = [key, initial.markets[0].pool];
  const spotStates = await valuation.readV4SpotStates(
    ethers.provider,
    manager.target,
    spotKeys,
    reference,
  );
  for (const pool of spotKeys) {
    const expected = await native.spot(pool, { blockTag: spotBlock.number });
    assert.deepEqual(spotStates.get(valuation.poolIdOf(pool)), {
      sqrtPriceX96: expected[0],
      liquidity: expected[1],
    });
  }
  await assert.rejects(
    () =>
      backend.prepareAction(user.address, {
        kind: "poolBuy",
        vault: vaultAddress,
        amountIn: Q,
        minOut: 0n,
      }),
    /minimum output/,
  );
  await assert.rejects(
    () => backend.loadMarket(other.address, user.address),
    /not registered/,
  );
  const expiring = await backend.prepareAction(
    user.address,
    { kind: "forwardRevenue", vault: vaultAddress },
    { ttlSeconds: 30 },
  );
  assert.equal(expiring.simulation, "passed");
  await network.provider.send("evm_increaseTime", [31]);
  await network.provider.send("evm_mine");
  await assert.rejects(() => backend.execute(expiring), /expired/);
  await native.setOwed(vaultAddress, 10n * Q);
  await quote.mint(native.target, 10n * Q);
  await assert.rejects(
    () =>
      backend.prepareAction(user.address, {
        kind: "depositQuote",
        vault: vaultAddress,
        shares: W,
        maxQuote: 3n * Q,
      }),
    (error: unknown) =>
      /Collect.*native venue revenue/.test(units.errorMessage(error)),
  );
  const collect = await backend.prepareAction(user.address, {
    kind: "claimRevenue",
    vault: vaultAddress,
  });
  assert.equal(collect.simulation, "passed");
  await backend.execute(collect);
  const m = await backend.loadMarket(vaultAddress, user.address);
  assert.equal(m.unclaimedRevenue, 0n);
  assert.equal(m.creatorCredit, 4n * Q);
  assert.equal(m.accumulationCash, 4n * Q);
  assert.equal(m.retirementCash, 2n * Q);
  await assert.rejects(
    () =>
      backend.prepareAction(user.address, {
        kind: "retire",
        vault: vaultAddress,
        budget: Q,
      }),
    (error: unknown) =>
      /No usable V3 reference/.test(units.errorMessage(error)),
  );
  const kind = await backend.prepareAction(user.address, {
    kind: "redeemInKind",
    vault: vaultAddress,
    shares: W,
  });
  assert(
    kind.simulation === "passed" || kind.simulation === "needs-approval",
    "in-kind remains available without v3",
  );
  // Native preparation is an explicit test delegate; final tx/approvals/simulation
  // still use the production common engine and production Fusion factory.
  const nativeModule = {
    venue,
    prepareLaunch: async (ctx: VenueContext, draft: LaunchDraft) => {
      const c = {
        name: draft.name,
        symbol: draft.symbol,
        metadataURI: draft.metadataURI,
        salt: draft.salt,
        maxSupply: CAP,
        seedShares: draft.seedShares,
        minCreatorShares: draft.minCreatorShares,
        quoteBudget: draft.quoteBudget,
        deadline: draft.deadline ?? BigInt(ctx.block!.timestamp + 1800),
        protocolData: ethers.AbiCoder.defaultAbiCoder().encode(
          ["uint256"],
          [100n * W],
        ),
      };
      return {
        venue,
        chainId: 31337,
        factory: factory.target,
        creator: ctx.account,
        block: ctx.block,
        launchConfig: c,
        predictedVault: await factory.predictVault(ctx.account, c.salt),
        predictedToken: await native.predict(c.symbol, c.salt),
        nativeValue: 0n,
        blockers: [],
        warnings: [],
      };
    },
  };
  const creatorEngine = new engine.LiveBackend(
    manifest,
    ethers.provider,
    async () => activeSigner,
    nativeModule,
  );
  const draft = {
    name: "Prepared live launch",
    symbol: "PREP",
    metadataURI: "ipfs://test-prepared",
    salt: ethers.id("engine prepared creation"),
    seedShares: 1000n * W,
    minCreatorShares: 900n * W,
    quoteBudget: 100n * W,
    basket: {
      assets: [token.target],
      amounts: [Q],
      routes: [[initial.markets[0].pool]],
    },
    revenue,
    mode: "withQuote",
    maxQuote: 100n * W + 10n * Q,
    venueOptions: {},
  };
  const wrong = new engine.LiveBackend(
    {
      ...manifest,
      contracts: { ...manifest.contracts, executor: native.target },
    },
    ethers.provider,
    async () => user,
  );
  await assert.rejects(() => wrong.load(user.address), /wiring differs/);
  if (venue === "bankr") {
    await assert.rejects(
      () => creatorEngine.prepareLaunch(user.address, draft),
      (error: unknown) =>
        typeof error === "object" && error !== null &&
        "code" in error && error.code === "UNSUPPORTED_LAUNCH_VENUE",
    );
    console.log(
      "PASS legacy Bankr local integration: existing quote issue/redeem/pool trade, revenue collection, account/expiry guards, wiring validation and in-kind availability remain supported; new native launch is explicitly rejected.",
    );
    return;
  }
  let launch = await creatorEngine.prepareLaunch(user.address, draft);
  assert.equal(launch.simulation, "needs-approval");
  await creatorEngine.approve(launch);
  assert.equal(
    await factory.isVault(launch.nativePlan.predictedVault),
    false,
    "approve only cannot create a market",
  );
  launch = await creatorEngine.prepareLaunch(user.address, draft);
  assert.equal(launch.simulation, "passed");
  const created = await creatorEngine.executeLaunch(launch);
  assert.equal(created.createdVault, launch.nativePlan.predictedVault);
  assert.equal(created.createdToken, launch.nativePlan.predictedToken);
  // Local registration → refresh fixture. The PoolManager and registry are real contracts;
  // the native adapter is a fixture, so this does not establish public launch readiness.
  const h0 = moduleFrom(
    bundled.outputFiles.find((x: { path: string }) => x.path.endsWith("h0.js")),
  );
  assert(
    !h0
      .h0Rows(initial, [])
      .some(
        (row: { index: { token: string } }) =>
          row.index.token === created.createdToken,
      ),
  );
  const refreshed = await creatorEngine.load(user.address);
  assert.equal(refreshed.markets.length, 2);
  const [registered] = h0.h0Rows(refreshed, []);
  assert.equal(registered.index.token, created.createdToken);
  assert.equal(registered.market.vault, created.createdVault);
  const shareToken = new ethers.Contract(
    created.createdToken,
    ["function balanceOf(address) view returns (uint256)"],
    ethers.provider,
  );
  assert.equal(
    registered.market.userShares,
    await shareToken.balanceOf(user.address, {
      blockTag: refreshed.block.number,
    }),
  );
  assert(registered.market.userShares > 0n);
  assert.equal(registered.index.change, undefined);
  assert.equal(registered.price, null);
  assert.equal(
    registered.spot,
    h0.tokenAmount(
      registered.market.valuation?.poolPriceQuote,
      refreshed.quote,
    ),
  );
  assert.equal(
    h0.totalBacking({
      ...refreshed,
      warnings: [{ code: "MARKET_READ_FAILED" }],
    }),
    undefined,
  );
  const stale = {
    ...refreshed,
    block: { ...refreshed.block, hash: ethers.ZeroHash },
  };
  assert.equal(h0.h0Rows(stale, [])[0].spot, "—");
  assert.equal(h0.totalBacking(stale), undefined);
  assert.equal(h0.tokenAmount(1234567n, refreshed.quote), "1.234567 USDC");
  console.log(
    "PASS H0 registration → refresh fixture (local registry and PoolManager, mocked native launch).",
  );
  // A settlement-only backing basket exercises the real funded Quick Buy
  // issuance path without requiring a public quoter or external router.
  const quickConfig = { ...config, symbol: "QUICK", salt: ethers.id("journal quick buy"),
    deadline: BigInt((await ethers.provider.getBlock("latest")).timestamp + 1800) };
  const quickVault = await factory.predictVault(owner.address, quickConfig.salt);
  await factory.createVaultInKind({ assets: [quote.target], amounts: [1000n * Q], routes: [[]] }, quickConfig, revenue);
  const quickShare = await (await ethers.getContractAt("FusionVault", quickVault)).token();
  const { runQuickBuy } = moduleFrom(bundled.outputFiles.find((x: { path: string }) => x.path.endsWith("quickBuy.js")));
  const cashBeforeQuick = await quote.balanceOf(user.address);
  const quickResult = await runQuickBuy(backend, { account: user.address, token: quickShare, amountIn: 10n * Q, slippageBps: 100 });
  assert.equal(quickResult.issuance, true);
  assert.ok(quickResult.received > 0n);
  assert.ok(cashBeforeQuick - await quote.balanceOf(user.address) <= 10n * Q);
  assert.equal(cashBeforeQuick - await quote.balanceOf(user.address), quickResult.spent);
  assert.equal(quickResult.refund, 10n * Q - quickResult.spent);
  assert.equal(await quote.allowance(user.address, quickVault), 0n);
  console.log("PASS funded Quick Buy issuance: bounded approval, fresh funded simulation and verified exact shares/refund.");
  const alteredNative = {
    ...nativeModule,
    prepareLaunch: async (ctx: VenueContext, d: LaunchDraft) => {
      const result = await nativeModule.prepareLaunch(ctx, d);
      result.launchConfig.seedShares += 1n;
      return result;
    },
  };
  const badPlanner = new engine.LiveBackend(
    manifest,
    ethers.provider,
    async () => activeSigner,
    alteredNative,
  );
  await assert.rejects(
    () =>
      badPlanner.prepareLaunch(user.address, {
        ...draft,
        salt: ethers.id("bad-native-plan"),
      }),
    /changed the requested/,
  );
  if (process.env.LIVE_TEST_MANIFEST) {
    assert.equal(
      network.name,
      "localhost",
      "Fixture output requires a persistent localhost Hardhat node",
    );
    const destination = path.resolve(process.env.LIVE_TEST_MANIFEST);
    const outputManifest = {
      ...manifest,
      testFixture: true,
      testAccounts: { owner: owner.address, user: user.address },
      testMarkets: {
        firstVault: vaultAddress,
        createdVault: created.createdVault,
      },
      notice:
        "LOCAL TEST FIXTURE ONLY. Native launchpad creation and rewards are mocks; this is not a Base deployment.",
    };
    fs.writeFileSync(
      destination,
      JSON.stringify(
        outputManifest,
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        2,
      ) + "\n",
      { flag: "wx" },
    );
    console.log(`Local ${venue} fixture manifest: ${destination}`);
  }
  console.log(
    `PASS common frontend ${venue} local integration: real v4 quote issue/redeem/pool trade and prepared creation, six-decimal values, bounded approval-only phase, registry provenance, tamper/account/expiry guards, revenue collection, missing-reference fail-closed and in-kind availability. Native launch is explicitly a test fixture.`,
  );
}
main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
