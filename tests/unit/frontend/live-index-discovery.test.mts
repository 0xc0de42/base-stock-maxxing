import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { Interface, type JsonRpcProvider } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import type { IndexMarket, IndexDeployment } from "../../../frontend/src/fusion/index/types.ts";
import type { BlockRef, Address, LiveSnapshot } from "../../../frontend/src/fusion/live/types.ts";
const compiled = buildSync({ stdin: { contents: 'export * from "./src/fusion/index/originalHost"; export * from "./src/fusion/index/client"; export * from "./src/fusion/live/h0"; export * from "./src/fusion/index/abi";', resolveDir: new URL("../../../frontend/", import.meta.url).pathname }, bundle: true, platform: "node", format: "cjs", write: false, packages: "external" });
const loaded = { exports: {} as typeof import("../../../frontend/src/fusion/index/originalHost.ts") & typeof import("../../../frontend/src/fusion/index/client.ts") & typeof import("../../../frontend/src/fusion/live/h0.ts") & typeof import("../../../frontend/src/fusion/index/abi.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
const { IndexClient, indexOriginalHost, indexLiveMarket, h0Rows, INDEX_FACTORY_ABI, INDEX_ERC20_ABI } = loaded.exports;
const address = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const manifest: IndexDeployment = { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 1, settlementToken: address(1), contracts: { factory: address(2), implementation: address(3), executor: address(4) } };
const block: BlockRef = { number: 12, hash: "0x" + "ab".repeat(32), timestamp: 100 };
const quote = { address: address(1), name: "USD Coin", symbol: "USDC", decimals: 6 };
const market: IndexMarket = { address: address(10), name: "Portfolio", symbol: "PORT", metadataURI: "", creator: address(5), supply: 6n * 10n ** 18n, userShares: 0n, holdings: [], backingUsdc: 12000000n, closed: false, block };

test("deposit rows expose NAV/share and backing with explicit missing states, never trading statistics", () => {
  const live = indexLiveMarket(market, 1);
  const snapshot: LiveSnapshot = { issuanceModel: "deposit", venue: "clanker", chainId: 31337, factory: address(2), block, quote, markets: [live], warnings: [] };
  const stats = { [market.address.toLowerCase()]: { price: 7, supplyValue: 42, volume: 99, change: 120 } };
  const row = h0Rows(snapshot, [], stats)[0];
  assert.deepEqual(row.metrics, { basis: "deposit-nav", navPerShare: "2 USDC", backing: "12 USDC", navPerShareQuote: { kind: "some", value: 2000000n }, backingQuote: { kind: "some", value: 12000000n }, quote });
  assert.equal(row.price, null); assert.equal(row.mcap, null); assert.equal(row.volume, null); assert.equal(row.index.change, undefined);
  for (const unavailable of [indexLiveMarket({ ...market, backingUsdc: undefined }, 1), indexLiveMarket({ ...market, supply: 0n, backingUsdc: 0n }, 1)]) {
    const metrics = h0Rows({ ...snapshot, markets: [unavailable] }, [])[0].metrics;
    assert.equal(metrics.basis, "deposit-nav");
    if (metrics.basis === "deposit-nav") assert.deepEqual(metrics.navPerShareQuote, { kind: "none" });
  }
  const stale = h0Rows({ ...snapshot, block: { ...block, hash: "other" } }, [])[0].metrics;
  if (stale.basis === "deposit-nav") assert.deepEqual(stale.backingQuote, { kind: "none" });
  const native = h0Rows({ ...snapshot, markets: [{ ...live, issuanceModel: undefined }] }, [], stats)[0];
  assert.deepEqual(native.metrics, { basis: "native-spot" });
  assert.equal(native.price, 7); assert.equal(native.mcap, 42); assert.equal(native.volume, 99); assert.equal(native.index.change, 1.2);
});

test("96-market host shares concurrent and warm reads and invalidates block, reorg, account and deployment", async () => {
  const deployment = { ...manifest, contracts: { ...manifest.contracts } };
  const factory = new Interface(INDEX_FACTORY_ABI), erc = new Interface(INDEX_ERC20_ABI);
  let reads = 0, logs = 0, checks = 0, fail = false, current = block;
  let marketGate: Promise<void> | undefined;
  const event = factory.getEvent("PortfolioCreated"); assert.ok(event);
  const provider = testDouble<JsonRpcProvider>({
    getLogs: async () => { logs++; return Array.from({ length: 96 }, (_, i) => {
      const encoded = factory.encodeEventLog(event, [address(5), address(i + 10), address(i + 10), 1n, 1n]);
      return { ...encoded, blockNumber: 1 };
    }); },
    getBlock: async () => current,
    getBalance: async () => 0n,
    call: async () => erc.encodeFunctionResult("balanceOf", [0n]),
  });
  const client = testDouble<InstanceType<typeof IndexClient>>({ manifest: deployment, provider, block: async () => current,
    validate: async () => { checks++; }, unchanged: async (expected: BlockRef) => { if (expected.hash !== current.hash) throw new Error("reorg"); }, token: async () => quote,
    market: async (vault: Address, account: Address | undefined, at: BlockRef) => { reads++; await marketGate; if (fail) throw new Error("temporary"); return { ...market, address: vault, block: at, userShares: account ? 3n : 0n }; },
  });
  const host = indexOriginalHost(client, "test");
  await Promise.all([host.load(), host.load()]); assert.equal(reads, 96); assert.equal(logs, 1);
  await host.load(); assert.equal(reads, 96); assert.equal(checks, 3);
  await host.load(address(7)); assert.equal(reads, 192);
  current = { ...block, number: 13 }; await host.load(); assert.equal(reads, 288);
  current = { ...current, hash: "replacement" }; await host.load(); assert.equal(reads, 384);
  await assert.rejects(host.load(undefined, undefined, block), /reorg/);
  deployment.contracts = { ...deployment.contracts, factory: address(8) }; await host.load(); assert.equal(reads, 480);
  current = { ...current, number: 14 }; fail = true; const partial = await host.load(); assert.equal(partial.live?.warnings.length, 96);
  fail = false; await host.load(); assert.equal(reads, 672); await host.load(); assert.equal(reads, 672);
  current = { ...current, number: 15 };
  let release: () => void = () => { throw new Error("Gate was not initialized"); };
  marketGate = new Promise<void>(resolve => { release = resolve; });
  const cancelled = new AbortController();
  const rejected = assert.rejects(host.load(undefined, cancelled.signal), { name: "AbortError" });
  const active = host.load();
  await new Promise<void>(resolve => setImmediate(resolve));
  cancelled.abort(); release();
  await rejected;
  assert.equal((await active).live?.markets.length, 96);
  assert.equal(reads, 768);
  await host.load(); assert.equal(reads, 768);
});

test("token RPC reads coalesce across markets and retry failures with exact block hash isolation", async () => {
  const erc = new Interface(INDEX_ERC20_ABI); let calls = 0, codes = 0, fail = false;
  let currentHash = block.hash;
  let codeGate: Promise<void> | undefined;
  const client = new IndexClient(manifest, testDouble<JsonRpcProvider>({ getBlock: async () => ({ ...block, hash: currentHash }), getCode: async () => { codes++; await codeGate; if (fail) throw new Error("temporary"); return "0x01"; }, call: async (tx: { data: string }) => { calls++; const parsed = erc.parseTransaction(tx); assert.ok(parsed); return erc.encodeFunctionResult(parsed.name, [parsed.name === "name" ? "Asset" : parsed.name === "symbol" ? "ASSET" : 18n]); } }));
  await Promise.all(Array.from({ length: 96 }, () => client.token(address(9), block)));
  assert.equal(calls, 3); assert.equal(codes, 1);
  await client.token(address(9), block); assert.equal(calls, 3);
  await client.token(address(9), { ...block, hash: "replacement" }); assert.equal(calls, 6);
  fail = true; await assert.rejects(client.token(address(8), block), /temporary/); fail = false;
  await client.token(address(8), block); assert.equal(calls, 9);
  currentHash = "replacement";
  await assert.rejects(client.unchanged(block), /Chain snapshot changed/);
  currentHash = block.hash;
  await client.token(address(9), block); assert.equal(calls, 12);

  // A read already in flight at invalidation must not repopulate the cache.
  let release: () => void = () => { throw new Error("Gate was not initialized"); };
  codeGate = new Promise<void>(resolve => { release = resolve; });
  const pending = client.token(address(10), block);
  await Promise.resolve();
  currentHash = "replacement";
  await assert.rejects(client.unchanged(block), /Chain snapshot changed/);
  release(); await pending;
  currentHash = block.hash; codeGate = undefined;
  await client.token(address(10), block); assert.equal(calls, 18);
});

test("stored route marks share RPC reads, isolate routes and retry unavailable liquidity", async () => {
  const abi = new Interface(["function getPool(address,address,uint24) view returns(address)", "function token0() view returns(address)", "function token1() view returns(address)", "function fee() view returns(uint24)", "function factory() view returns(address)", "function liquidity() view returns(uint128)", "function slot0() view returns(uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)"]);
  let reads = 0, available = true;
  const route = { kind: "v3" as const, tokens: [address(1), address(9)], fees: [3000] };
  const client = new IndexClient(manifest, testDouble<JsonRpcProvider>({ call: async (tx: { data: string }) => {
    reads++; const parsed = abi.parseTransaction(tx); assert.ok(parsed);
    const results: Record<string, unknown[]> = { getPool: [available ? address(20) : address(0)], token0: [address(1)], token1: [address(9)], fee: [3000], factory: ["0x33128a8fC17869897dcE68Ed026d694621f6FDfD"], liquidity: [100n], slot0: [2n ** 96n, 0, 0, 1, 1, 0, true] };
    return abi.encodeFunctionResult(parsed.name, results[parsed.name]);
  } }));
  const ratios = await Promise.all(Array.from({ length: 96 }, () => client.ratio(address(9), route, block)));
  assert.ok(ratios.every(r => r && r.numerator === r.denominator)); assert.equal(reads, 8);
  await client.ratio(address(9), route, block); assert.equal(reads, 8);
  available = false; const another = { ...route, fees: [500] };
  assert.equal(await client.ratio(address(9), another, block), undefined); assert.equal(reads, 9);
  available = true; assert.ok(await client.ratio(address(9), another, block)); assert.equal(reads, 17);
  await client.ratio(address(9), route, { ...block, hash: "replacement" }); assert.equal(reads, 25);
});

test("shell never enumerates; detail reads only selected identity and preserves wallet/block guards", async () => {
  const factory = new Interface(INDEX_FACTORY_ABI), erc = new Interface(INDEX_ERC20_ABI);
  const reads: Address[] = [];
  let valid = true, unchanged = true;
  const provider = testDouble<JsonRpcProvider>({
    getLogs: async () => { throw new Error("Enumeration is forbidden"); },
    getBalance: async () => 17n,
    call: async (tx: { data: string }) => {
      if (tx.data.startsWith(erc.getFunction("balanceOf")!.selector)) return erc.encodeFunctionResult("balanceOf", [23n]);
      const call = factory.parseTransaction(tx); assert.equal(call?.name, "isVault");
      return factory.encodeFunctionResult("isVault", [true]);
    },
  });
  const client = testDouble<InstanceType<typeof IndexClient>>({ manifest, provider, block: async () => block,
    validate: async () => { if (!valid) throw new Error("wrong network"); },
    unchanged: async () => { if (!unchanged) throw new Error("reorg"); }, token: async () => quote,
    market: async (token: Address, account: Address | undefined, at: BlockRef) => {
      reads.push(token); assert.equal(at, block); assert.equal(account, address(7));
      return { ...market, address: token, userShares: 19n };
    },
  });
  const host = indexOriginalHost(client, "scoped");
  assert.ok(host.loadShell && host.loadTokenSnapshot);
  const shell = await host.loadShell(address(7)); assert.equal(shell.kind, "ok");
  if (shell.kind === "ok") { assert.deepEqual(shell.value.live?.markets, []); assert.equal(shell.value.live?.quoteBalance, 23n); assert.equal(shell.value.live?.nativeBalance, 17n); }
  assert.equal(reads.length, 0);
  const detail = await host.loadTokenSnapshot({ chainId: 8453, address: address(10) }, address(7));
  assert.equal(detail.kind, "ok");
  if (detail.kind === "ok") { assert.equal(detail.value.live?.markets.length, 1); assert.equal(detail.value.live?.markets[0].userShares, 19n); assert.equal(detail.value.live?.markets[0].valuation?.backingQuote, market.backingUsdc); }
  assert.deepEqual(reads.map(value => value.toLowerCase()), [address(10)]);
  assert.equal((await host.loadTokenSnapshot({ chainId: 1, address: address(10) })).kind, "error");
  assert.equal((await host.loadShell(address(0))).kind, "error");
  valid = false; assert.equal((await host.loadShell()).kind, "error"); valid = true;
  unchanged = false; assert.equal((await host.loadShell()).kind, "error"); unchanged = true;
  const controller = new AbortController(); controller.abort();
  assert.deepEqual(await host.loadTokenSnapshot({ chainId: 8453, address: address(10) }, undefined, controller.signal), { kind: "error", error: { code: "CANCELLED", message: "Read cancelled." } });
  assert.deepEqual(reads.map(value => value.toLowerCase()), [address(10)]);
});
