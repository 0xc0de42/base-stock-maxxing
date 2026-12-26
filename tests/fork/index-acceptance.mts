import { requiredEnv } from "../../scripts/lib/values.cts";
import { testDouble } from "../helpers/test-double.cts";
import type { Provider, Signer } from "ethers";
import { Network, type Result } from "ethers";
import { present } from "../../scripts/lib/values.cts";
import type { TransactionResponse } from "ethers";
import { recordValue, addressValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  AddressLike,
  Addressable,
  Contract,
  Interface,
  JsonRpcProvider,
  Typed,
  formatUnits,
  parseUnits,
} from "ethers";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = new URL(process.env.FRONTEND_URL || "http://127.0.0.1:3277");
const endpoint = new URL(
  requiredEnv("RPC_URL"),
);
for (const u of [origin, endpoint])
  assert.equal(
    u.href,
    `http://127.0.0.1:${u.port}/`,
    "Local isolated fixture required",
  );
const dir = path.resolve(
  process.env.EVIDENCE_DIR || path.join(root, "test-results/deposit-index"),
);
await mkdir(dir, { recursive: true });
const json = (v: unknown) =>
  JSON.stringify(
    v,
    (_, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  ) + "\n";
const rpc = new JsonRpcProvider(endpoint.href, undefined, {
  cacheTimeout: -1,
  pollingInterval: 100,
});
const proxy = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
  cacheTimeout: -1,
});
const result: {
  status: string;
  app: string;
  rpc: string;
  transactions: Array<
    | {
        label: unknown;
        hash: unknown;
        block: unknown;
        blockHash: unknown;
        gasUsed: unknown;
      }
    | {
        label: unknown;
        hash: unknown;
        block: unknown;
        blockHash: unknown;
        status: number;
      }
    | {
        label: string;
        hash: unknown;
        block: unknown;
        blockHash: unknown;
        gasUsed: unknown;
      }
    | { label: string; hash: unknown; block: unknown; blockHash: unknown }
  >;
  fixture?: { number: number; hash: string | null; upstreamHash: unknown };
  clientExports?: string[];
  error?: {};
  actual?: {
    vault: string | Addressable;
    initialBudgetUsdcRaw: unknown;
    initialSpentUsdcRaw: bigint;
    initialShares: bigint;
    initialCreatorOwnership: string;
    nativeReservePurchaseUsdcRaw: number;
    initialBackingSpotUsdcRaw: unknown;
    depositBudgetUsdcRaw: unknown;
    depositSpentUsdcRaw: bigint;
    depositorShares: unknown;
    redeemedUsdcRaw: bigint;
    routeKinds: unknown;
    initialMarket: unknown;
    proportionalBackingPreserved: true;
    boundsRollback: true;
    accountChangeBlocked: true;
    networkChangeBlocked: true;
    quoteMutationBlocked: true;
    donationsIgnored: true;
    fullRedemptionClosed: true;
    closedVaultUnsolicitedRemaindersRaw: bigint[];
  };
} = {
  status: "failed",
  app: origin.href,
  rpc: endpoint.href,
  transactions: [],
};
const NOICE = "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69";
const v4Asset = "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC";
const WETH = "0x4200000000000000000000000000000000000006";
const ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function transfer(address,uint256) returns(bool)",
];
const artifact = async (name: string) =>
  JSON.parse(
    await readFile(
      path.join(
        root,
        `contracts/artifacts/contracts/index/${name}.sol/${name}.json`,
      ),
      "utf8",
    ),
  ).abi;
let snapshot;
try {
  const config = await (await fetch(new URL("/api/config", origin))).json();
  assert(config.configured);
  config.manifest = config.indexDeployment ?? config.manifest;
  assert.equal(config.manifest.issuanceModel, "deposit");
  assert.equal(config.manifest.chainId, 31337);
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  assert.equal(new URL(config.localWalletRpc).href, endpoint.href);
  const pin = JSON.parse(
    await readFile(path.join(root, "contracts/config/base-fork.json"), "utf8"),
  );
  assert.equal(
    (await rpc.send("anvil_nodeInfo", [])).forkConfig.forkBlockNumber,
    Number(process.env.QA_FORK_BLOCK_NUMBER || pin.blockNumber),
  );
  assert.equal((await rpc.getBlock(pin.blockNumber))!.hash, pin.blockHash);
  const start = await rpc.getBlock("latest");
  assert.equal((await proxy.getBlock(start!.number))!.hash, start!.hash);
  result.fixture = {
    number: start!.number,
    hash: start!.hash,
    upstreamHash: pin.blockHash,
  };
  snapshot = await rpc.send("evm_snapshot", []);
  await rpc.send("evm_mine", []);
  const compiled = await build({
    entryPoints: [path.join(root, "frontend/src/fusion/index/client.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
  });
  // esbuild executes this same module; retain its exported TypeScript surface.
  const mod = {
    exports: {} as typeof import("../../frontend/src/fusion/index/client.ts"),
  };
  Function(
    "require",
    "module",
    "exports",
    compiled.outputFiles[0].text,
  )(createRequire(import.meta.url), mod, mod.exports);
  const lib = mod.exports;
  const manifest = config.manifest;
  const [creator, depositor] = await Promise.all([
    rpc.getSigner(2),
    rpc.getSigner(3),
  ]);
  const factory = new Contract(
    manifest.contracts.factory,
    await artifact("IndexFactory"),
    creator,
  );
  const vaultAbi = await artifact("IndexVault");
  const usdc = new Contract(manifest.settlementToken, erc20, rpc);
  const watched = [
    usdc,
    ...[NOICE, v4Asset, WETH].map((a) => new Contract(a, erc20, rpc)),
  ];
  async function mined(
    label: string,
    transaction: Promise<TransactionResponse>,
  ) {
    const tx = await transaction,
      receipt = await tx.wait();
    assert.equal(receipt!.status, 1);
    await writeFile(
      path.join(dir, label.replaceAll(" ", "-") + "-receipt.json"),
      json(await rpc.send("eth_getTransactionReceipt", [receipt!.hash])),
    );
    result.transactions.push({
      label,
      hash: receipt!.hash,
      block: receipt!.blockNumber,
      blockHash: receipt!.blockHash,
      gasUsed: receipt!.gasUsed,
    });
    return receipt;
  }
  async function reverted(
    label: string,
    transaction: () => Promise<TransactionResponse>,
  ) {
    try {
      await (await transaction()).wait();
      assert.fail("Expected mined revert");
    } catch (error) {
      assert.equal(
        recordValue(recordValue(error).receipt).status,
        0,
        error instanceof Error ? error.message : String(error),
      );
      await writeFile(
        path.join(dir, label.replaceAll(" ", "-") + "-receipt.json"),
        json(
          await rpc.send("eth_getTransactionReceipt", [
            recordValue(recordValue(error).receipt).hash,
          ]),
        ),
      );
      result.transactions.push({
        label,
        hash: recordValue(recordValue(error).receipt).hash,
        block: recordValue(recordValue(error).receipt).blockNumber,
        blockHash: recordValue(recordValue(error).receipt).blockHash,
        status: 0,
      });
      return recordValue(error).receipt;
    }
  }
  async function clean(vault: AddressLike | Typed) {
    for (const token of watched) {
      assert.equal(await token.balanceOf(factory.target), 0n);
      assert.equal(await token.balanceOf(manifest.contracts.executor), 0n);
      assert.equal(
        await token.allowance(manifest.contracts.executor, ROUTER),
        0n,
      );
      if (vault)
        assert.equal(
          await token.allowance(vault, manifest.contracts.executor),
          0n,
        );
    }
  }
  const context = {
    lib,
    manifest,
    creator,
    depositor,
    factory,
    vaultAbi,
    usdc,
    watched,
    mined,
    reverted,
    clean,
  };
  result.clientExports = Object.keys(lib);
  async function runLifecycle() {
    const client = new lib.IndexClient(manifest, rpc),
      iface = new Interface(await artifact("IndexFactory"));
    const quote = await client.prepareCreate(
      addressValue(creator.address),
      createInput("Deposit Index Acceptance", "DTEST"),
    );
    assert.equal(quote.maxUsdc, 850000000n);
    assert.deepEqual(quote.rows.map((r) => r.route.kind).sort(), ["v3", "v4"]);
    const walletChanged = {
      kind: "error",
      error: { code: "WALLET_CHANGED", message: "Wallet changed. Prepare the quote again." },
    };
    assert.deepEqual(await client.checkQuote(quote, depositor), walletChanged);
    assert.deepEqual(
      await client.checkQuote({ ...quote, maxUsdc: quote.maxUsdc + 1n }, creator),
      { kind: "error", error: { code: "QUOTE_CHANGED", message: "Quote changed. Prepare it again." } },
    );
    assert.deepEqual(
      await client.checkQuote(
        quote,
        testDouble<Signer>({
          getAddress: () => Promise.resolve(creator.address),
          provider: testDouble<Provider>({
            getNetwork: () => Promise.resolve(Network.from(8453)),
          }),
        }),
      ),
      walletChanged,
    );
    await mined(
      "approve initial basket",
      usdc.connect(creator).getFunction("approve")(
        factory.target,
        quote.maxUsdc,
      ),
    );
    const initialUsdc = await usdc.balanceOf(creator.address);
    const decoded = iface.decodeFunctionData("createPortfolio", quote.data)[0];
    const bad = {
      name: decoded.name,
      symbol: decoded.symbol,
      metadataURI: decoded.metadataURI,
      salt: decoded.salt,
      assets: [...decoded.assets],
      amounts: [...decoded.amounts],
      routes: decoded.routes.map((r: Result) => ({
        protocol: r.protocol,
        v4: r.v4.map((p: Result) => ({
          currency0: p.currency0,
          currency1: p.currency1,
          fee: p.fee,
          tickSpacing: p.tickSpacing,
          hooks: p.hooks,
        })),
        tokens: [...r.tokens],
        fees: [...r.fees],
      })),
      maxQuote: 1n,
      deadline: decoded.deadline,
    };
    await reverted("insufficient creation budget", () =>
      factory.createPortfolio(bad, { gasLimit: 10000000 }),
    );
    assert.equal(await usdc.balanceOf(creator.address), initialUsdc);
    assert.equal(await rpc.getCode(present(quote.predictedVault)), "0x");
    assert.equal(await factory.isVault(quote.predictedVault), false);
    await clean(present(quote.predictedVault));
    const launch = await client.execute({ q: quote, signer: creator });
    await writeFile(
      path.join(dir, "create-receipt.json"),
      json(await rpc.send("eth_getTransactionReceipt", [launch.hash])),
    );
    result.transactions.push({
      label: "create",
      hash: launch.hash,
      block: launch.blockNumber,
      blockHash: launch.blockHash,
      gasUsed: launch.gasUsed,
    });
    const vault = new Contract(present(quote.predictedVault), vaultAbi, rpc),
      assets = await vault.constituents();
    const tokens = assets.map(
      (a: string | Addressable) => new Contract(a, erc20, rpc),
    );
    const supply = await vault.totalSupply(),
      spent = initialUsdc - (await usdc.balanceOf(creator.address));
    assert(spent > 0n && spent <= 850000000n);
    assert.equal(supply, spent * 10n ** 12n);
    assert.equal(await vault.balanceOf(creator.address), supply);
    assert.equal(await vault.balanceOf(vault.target), 0n);
    assert.equal(await vault.balanceOf(factory.target), 0n);
    assert.deepEqual(
      await Promise.all(tokens.map((t) => vault.collateralBalance(t.target))),
      quote.rows.map((r) => r.amount),
    );
    assert.deepEqual(
      await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
      quote.rows.map((r) => r.amount),
    );
    await clean(vault.target);
    const initialMarket = await client.market(
      addressValue(vault.target),
      addressValue(creator.address),
    );
    assert.equal(initialMarket.supply, supply);
    assert.equal(initialMarket.userShares, supply);
    const deposit = await client.prepareDeposit(
      addressValue(depositor.address),
      addressValue(vault.target),
      "100",
      "1",
    );
    const beforeDeposit = {
      usdc: await usdc.balanceOf(depositor.address),
      collateral: await Promise.all(
        tokens.map((t) => vault.collateralBalance(t.target)),
      ),
    };
    const deposited = await client.execute({ q: deposit, signer: depositor });
    result.transactions.push({
      label: "deposit",
      hash: deposited.hash,
      block: deposited.blockNumber,
      blockHash: deposited.blockHash,
      gasUsed: deposited.gasUsed,
    });
    const depositSpent =
        beforeDeposit.usdc - (await usdc.balanceOf(depositor.address)),
      afterSupply = await vault.totalSupply();
    assert(depositSpent > 0n && depositSpent <= 100000000n);
    assert.equal(afterSupply, supply + deposit.shares);
    assert.equal(await vault.balanceOf(depositor.address), deposit.shares);
    assert.equal(await vault.balanceOf(creator.address), supply);
    const afterCollateral = await Promise.all(
      tokens.map((t) => vault.collateralBalance(t.target)),
    );
    afterCollateral.forEach((value, i) => {
      assert.equal(value, beforeDeposit.collateral[i] + deposit.rows[i].amount);
      assert(
        value * supply >= beforeDeposit.collateral[i] * afterSupply,
        "Existing backing per share must not decrease",
      );
    });
    await clean(vault.target);
    const balances = async () => ({
      usdc: await usdc.balanceOf(depositor.address),
      shares: await vault.balanceOf(depositor.address),
      supply: await vault.totalSupply(),
      collateral: await Promise.all(
        tokens.map((t) => vault.collateralBalance(t.target)),
      ),
      actual: await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
    });
    const deadline = BigInt((await rpc.getBlock("latest"))!.timestamp + 300);
    await mined(
      "approve insufficient deposit limit",
      usdc.connect(depositor).getFunction("approve")(vault.target, 1n),
    );
    let beforeFailure = await balances();
    await reverted("insufficient deposit maximum", () =>
      vault.connect(depositor).getFunction("depositQuote")(
        parseUnits("100", 18),
        1n,
        deadline,
        { gasLimit: 8000000 },
      ),
    );
    assert.deepEqual(await balances(), beforeFailure);
    await clean(vault.target);
    beforeFailure = await balances();
    await reverted("impossible redemption minimum", () =>
      vault.connect(depositor).getFunction("redeemQuote")(
        deposit.shares,
        parseUnits("1000000", 6),
        deadline,
        { gasLimit: 8000000 },
      ),
    );
    assert.deepEqual(await balances(), beforeFailure);
    await clean(vault.target);
    const redemption = await client.prepareRedeem({
      account: addressValue(depositor.address),
      address: addressValue(vault.target),
      sharesText: formatUnits(deposit.shares, 18),
      slippage: "1", }
    );
    const redeemed = await client.execute({ q: redemption, signer: depositor });
    result.transactions.push({
      label: "redeem to USDC",
      hash: redeemed.hash,
      block: redeemed.blockNumber,
      blockHash: redeemed.blockHash,
      gasUsed: redeemed.gasUsed,
    });
    const returned =
      (await usdc.balanceOf(depositor.address)) - beforeFailure.usdc;
    assert(returned > 0n);
    assert.equal(await vault.totalSupply(), supply);
    assert.equal(await vault.balanceOf(depositor.address), 0n);
    await clean(vault.target);
    const small = await client.prepareRedeem({
      account: addressValue(creator.address),
      address: addressValue(vault.target),
      sharesText: "1",
      slippage: "1",
      inKind: true, }
    );
    const smallReceipt = await client.execute({ q: small, signer: creator });
    result.transactions.push({
      label: "redeem basket assets",
      hash: smallReceipt.hash,
      block: smallReceipt.blockNumber,
      blockHash: smallReceipt.blockHash,
    });
    const beforeDonation = {
      supply: await vault.totalSupply(),
      preview: [...(await vault.previewDeposit(parseUnits("1", 18)))],
      collateral: await Promise.all(
        tokens.map((t) => vault.collateralBalance(t.target)),
      ),
    };
    for (const token of tokens)
      await mined(
        "unsolicited one-unit backing transfer",
        token.connect(creator).getFunction("transfer")(vault.target, 1n),
      );
    assert.equal(await vault.totalSupply(), beforeDonation.supply);
    assert.deepEqual(
      [...(await vault.previewDeposit(parseUnits("1", 18)))],
      beforeDonation.preview,
    );
    assert.deepEqual(
      await Promise.all(tokens.map((t) => vault.collateralBalance(t.target))),
      beforeDonation.collateral,
    );
    const finalQuote = await client.prepareRedeem({
      account: addressValue(creator.address),
      address: addressValue(vault.target),
      sharesText: formatUnits(await vault.balanceOf(creator.address), 18),
      slippage: "1",
      inKind: true, }
    );
    const finalReceipt = await client.execute({ q: finalQuote, signer: creator });
    result.transactions.push({
      label: "redeem all and close",
      hash: finalReceipt.hash,
      block: finalReceipt.blockNumber,
      blockHash: finalReceipt.blockHash,
    });
    assert.equal(await vault.totalSupply(), 0n);
    assert.equal(await vault.closed(), true);
    assert.deepEqual(
      await Promise.all(tokens.map((t) => vault.collateralBalance(t.target))),
      tokens.map(() => 0n),
    );
    assert.deepEqual(
      await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
      tokens.map(() => 1n),
    );
    await assert.rejects(
      () =>
        client.prepareDeposit(
          addressValue(creator.address),
          addressValue(vault.target),
          "10",
          "1",
        ),
      /closed/,
    );
    await assert.rejects(() => vault.previewDeposit(1n));
    await clean(vault.target);
    result.actual = {
      vault: vault.target,
      initialBudgetUsdcRaw: quote.maxUsdc,
      initialSpentUsdcRaw: spent,
      initialShares: supply,
      initialCreatorOwnership: "100%",
      nativeReservePurchaseUsdcRaw: 0,
      initialBackingSpotUsdcRaw: initialMarket.backingUsdc,
      depositBudgetUsdcRaw: deposit.maxUsdc,
      depositSpentUsdcRaw: depositSpent,
      depositorShares: deposit.shares,
      redeemedUsdcRaw: returned,
      routeKinds: quote.rows.map((r) => r.route.kind),
      initialMarket,
      proportionalBackingPreserved: true,
      boundsRollback: true,
      accountChangeBlocked: true,
      networkChangeBlocked: true,
      quoteMutationBlocked: true,
      donationsIgnored: true,
      fullRedemptionClosed: true,
      closedVaultUnsolicitedRemaindersRaw: tokens.map(() => 1n),
    };
  }

  await runLifecycle();
  assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  snapshot = undefined;
  if (process.env.INDEX_SKIP_DEMO !== "1") {
    const demoClient = new lib.IndexClient(manifest, rpc);
    const demoQuote = await demoClient.prepareCreate(
      addressValue(creator.address),
      createInput("Deposit Index Demo", "DINDEX"),
    );
    const demoReceipt = await demoClient.execute({ q: demoQuote, signer: creator });
    await writeFile(
      path.join(dir, "live-demo.json"),
      json({
        app: origin.href,
        rpc: endpoint.href,
        vault: demoQuote.predictedVault,
        transaction: demoReceipt.hash,
        block: demoReceipt.blockNumber,
        blockHash: demoReceipt.blockHash,
        market: await demoClient.market(
          present(demoQuote.predictedVault),
          addressValue(creator.address),
        ),
      }),
    );
  }
  result.status = "passed";
} catch (error) {
  result.error =
    (error && typeof error === "object" && "stack" in error
      ? error.stack
      : undefined) || String(error);
  throw error;
} finally {
  if (snapshot) assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  await writeFile(path.join(dir, "result.json"), json(result));
  const hashes: Record<string, string> = {};
  for (const folder of [
    "contracts/contracts/index",
    "frontend/src/fusion/index",
  ]) {
    for (const file of (await readdir(path.join(root, folder))).sort()) {
      const relative = `${folder}/${file}`;
      try {
        hashes[relative] = createHash("sha256")
          .update(await readFile(path.join(root, relative)))
          .digest("hex");
      } catch {
        /* Subdirectories are recorded separately by their files as needed. */
      }
    }
  }
  await writeFile(path.join(dir, "source-sha256.json"), json(hashes));
  rpc.destroy();
  proxy.destroy();
}

function createInput(name: string, symbol: string) {
  return {
    name,
    symbol,
    description: "Deposit-driven mixed V3/V4 portfolio acceptance",
    budgetUsdc: "850",
    slippagePercent: "1",
    picks: [
      { address: NOICE, weight: "50" },
      { address: v4Asset, weight: "50" },
    ],
  };
}
