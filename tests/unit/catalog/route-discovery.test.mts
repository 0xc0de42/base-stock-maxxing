import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.ts";
import { openClankerIndex } from "../../../backend/src/catalog/indexer/storage.ts";
import { startRouteSweep } from "../../../backend/src/catalog/trading-routes/sweep.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Interface, ZeroAddress, getAddress, solidityPacked, toBeHex, type JsonRpcProvider } from "ethers";
import { assetDestinationQuery, decodeAssetLoadHttpResponseV2, err, none, ok, some } from "@fusion/catalog-contracts";
import { discoverRoute } from "../../../backend/src/catalog/trading-routes/discovery.ts";
import { decodeClankerLaunch, earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { BASE_USDC, BASE_V3_FACTORY, BASKET_WETH, V3_BASKET_QUOTER_ABI, V4_BASKET_QUOTER_ABI } from "../../../packages/fusion-read/src/routeQuotes.ts";
import { BASE_POOL_MANAGER } from "../../../packages/fusion-read/src/spot.ts";
import { POSITIONS } from "../../../packages/fusion-read/src/clankerRegistration.ts";
import { testDouble } from "../../helpers/test-double.cts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };
import { silentLogger } from "../../helpers/log.mts";

const block = { number: 68_001_982, hash: toBeHex(42,32), timestamp: 123 };
const launches = receipts.map(r => decodeClankerLaunch(r.log));
function launchFor(version: string) {
  const result = launches.find(l => l.kind === "ok" && l.value.version === version);
  assert.equal(result?.kind, "ok");
  return result.value;
}
const legacy = launchFor("v0");
const token = getAddress(legacy.token);
const v4 = launchFor("v4");
const hook = "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC";
const unsupported = err({ status: "unavailable", reason: "UNSUPPORTED_POOL" });
const illiquid = err({ status: "unavailable", reason: "INSUFFICIENT_LIQUIDITY" });
const decimals = "function decimals() view returns(uint8)";
const v3Abi = new Interface([
  decimals, ...POSITIONS, ...V3_BASKET_QUOTER_ABI,
  "function getPool(address,address,uint24) view returns(address)",
  "function token0() view returns(address)", "function token1() view returns(address)",
  "function fee() view returns(uint24)", "function tickSpacing() view returns(int24)",
  "function liquidity() view returns(uint128)", "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
]);
const v4Abi = new Interface([
  decimals, ...V4_BASKET_QUOTER_ABI, "function factory() view returns(address)",
  "function deploymentInfoForToken(address) view returns(address,address,address)",
  "function tokenRewards(address) view returns(tuple(address,tuple(address,address,uint24,int24,address),uint256,uint256,uint16[],address[],address[]))",
  "function extsload(bytes32[]) view returns(bytes32[])",
]);
type Tx = { data: string; to: string; blockTag: number };
function provider(call: (tx: Tx) => string, replaced = false, current = block) {
  let reads = 0;
  return testDouble<JsonRpcProvider>({
    getNetwork: async () => ({chainId: 31337n}),
    getBlock: async () => replaced && ++reads > 1 ? null : current,
    getCode: async () => "0x1234",
    call: async (tx: Tx) => {
      assert.equal(tx.blockTag, block.number);
      return call(tx);
    },
  });
}
function v3Fixture(overrides: { liquidity?: bigint; owner?: string; spacing?: bigint; sale?: bigint; buy?: bigint;
  replaced?: boolean; fail?: "sale" | "network" | "upstream" } = {}, current = block) {
  const quotes: Array<{ method: string; path: string; amount: bigint }> = [];
  const rpc = provider(tx => {
    const call = v3Abi.parseTransaction(tx);
    assert.ok(call);
    const respond = (...values: unknown[]) => v3Abi.encodeFunctionResult(call.fragment, values);
    switch (call.name) {
      case "decimals": return respond(18);
      case "positions":
        assert.equal(call.args[0], 1119330n);
        return respond(0, ZeroAddress, token, BASE_USDC, 10000, -200, 200, 1, 0, 0, 0, 0);
      case "getPool": return respond(toBeHex(37,20));
      case "token0": return respond(token);
      case "token1": return respond(BASE_USDC);
      case "fee": return respond(10000);
      case "factory": return respond(overrides.owner ?? BASE_V3_FACTORY);
      case "WETH9": return respond(BASKET_WETH);
      case "tickSpacing": return respond(overrides.spacing ?? 200n);
      case "liquidity": return respond(overrides.liquidity ?? 1n);
      case "slot0": return respond(1n << 96n, 0, 0, 0, 0, 0, true);
      case "quoteExactOutput":
      case "quoteExactInput":
        quotes.push({ method: call.name, path: call.args[0], amount: call.args[1] });
        if (call.name === "quoteExactOutput") return respond(overrides.buy ?? 1_010_000n, [], [], 100);
        if (overrides.fail === "sale") throw Object.assign(new Error("reverted"), {code:"CALL_EXCEPTION"});
        if (overrides.fail === "upstream") throw Object.assign(new Error("missing revert data"), {
          code: "CALL_EXCEPTION", data: null, info: { error: { code: -32000, message: "upstream timed out" } },
        });
        if (overrides.fail === "network") throw Object.assign(new Error("offline"), {code:"NETWORK_ERROR"});
        return respond(overrides.sale ?? 990_000n, [], [], 100);
      default: assert.fail("unexpected call " + call.name);
    }
  }, overrides.replaced, current);
  return { rpc, quotes };
}

test("a V0 position attests the exact USDC path and verifies a sale of the purchased amount", async () => {
  const { rpc, quotes } = v3Fixture();
  assert.deepEqual(await discoverRoute(rpc, legacy, block), ok({
    route: { kind: "v3", tokens: [BASE_USDC, token], fees: [10000] }, positionId: 1119330n,
  }));
  const path = solidityPacked(["address","uint24","address"], [token,10000,BASE_USDC]);
  assert.deepEqual(quotes, [
    { method:"quoteExactOutput", path, amount:1_000_000n },
    { method:"quoteExactInput", path, amount:1_000_000n },
  ]);
});

test("missing evidence, substituted V3 pools and insufficient liquidity never reach a sale", async () => {
  const { rpc } = v3Fixture();
  for (const positionId of [none<string>(), some("0"), some("invalid")]) {
    assert.deepEqual(await discoverRoute(rpc, {...legacy, positionId}, block), unsupported);
  }
  for (const overrides of [{ owner: ZeroAddress }, { spacing: 100n }]) {
    const fixture = v3Fixture(overrides);
    assert.deepEqual(await discoverRoute(fixture.rpc, legacy, block), unsupported);
    assert.deepEqual(fixture.quotes, []);
  }
  for (const overrides of [{ liquidity: 0n }, { buy: 4_500_000n }, { buy: 0n }]) {
    const fixture = v3Fixture(overrides);
    assert.deepEqual(await discoverRoute(fixture.rpc, legacy, block), illiquid);
    assert.ok(!fixture.quotes.some(q => q.method === "quoteExactInput"));
  }
});

test("sale failures and zero net proceeds differ from RPC outages, post-fork assets and replaced blocks", async () => {
  for (const rpc of [v3Fixture({ fail: "sale" }).rpc, v3Fixture({ sale: 0n }).rpc, v3Fixture({ sale: 2n }).rpc]) {
    assert.deepEqual(await discoverRoute(rpc, legacy, block), err({status:"unavailable",reason:"SALE_FAILED"}));
  }
  for (const [fail, message] of [["network", "offline"], ["upstream", "missing revert data"]] as const) {
    const result = await discoverRoute(v3Fixture({fail}).rpc, legacy, block);
    assert(result.kind === "error" && result.error.status === "failed" && result.error.cause instanceof Error);
    assert.equal(result.error.cause.message, message);
  }
  assert.deepEqual(await discoverRoute(v3Fixture({replaced:true}).rpc, legacy, block), err({status:"retry",reason:"BLOCK_REPLACED"}));
  assert.deepEqual(await discoverRoute(v3Fixture().rpc, {...legacy,blockNumber:block.number+1}, block),
    err({status:"unavailable",reason:"NOT_ON_FORK"}));
});

test("V4 only accepts the reviewed locker hook and inverts its WETH bridge for an exact-input sale", async () => {
  const token = getAddress(v4.token);
  const [a,b] = [token,BASKET_WETH].sort((x,y) => BigInt(x) < BigInt(y) ? -1 : 1);
  const quotes: string[][] = [];
  function locker(registeredHook: string, replaced = false, bridge = 1n, liquidity = 1n,
    currency: string = BASKET_WETH, token = getAddress(v4.token)) {
    const [a,b] = [token,currency].sort((x,y) => BigInt(x) < BigInt(y) ? -1 : 1);
    return provider(tx => {
      const call = v4Abi.parseTransaction(tx);
      assert.ok(call);
      const respond = (...values: unknown[]) => v4Abi.encodeFunctionResult(call.fragment, values);
      switch (call.name) {
        case "decimals": return respond(18);
        case "deploymentInfoForToken": return respond(token, registeredHook, toBeHex(17,20));
        case "factory": return respond(v4.factory);
        case "tokenRewards": return respond([token, [a,b,0x800000,200,registeredHook], 12, 1, [], [], []]);
        case "extsload": return respond([1n << 96n,bridge,1n << 96n,liquidity].map(n => toBeHex(n,32)));
        case "poolManager": return respond(BASE_POOL_MANAGER);
        case "quoteExactInput":
        case "quoteExactOutput":
          assert.equal(call.args[0].exactCurrency, token);
          assert.equal(call.args[0].exactAmount, 1_000_000n);
          quotes.push(call.args[0].path.map((p: {intermediateCurrency:string}) => p.intermediateCurrency));
          return respond(1_000_000, 100);
        default: assert.fail("unexpected call " + call.name);
      }
    }, replaced);
  }
  for (const currency of [ZeroAddress, toBeHex(BigInt(BASE_USDC) + 1n,20)]) {
    assert.deepEqual(await discoverRoute(locker(hook, false, 1n, 1n, currency), v4, block),
      err({ status: "unavailable", reason: "UNSUPPORTED_CURRENCY" }));
  }
  // Historical REGENT launch pools had zero active liquidity despite a live bridge.
  for (const address of ["0xc000c94ec7c2f2c4e67630d3e701dd7317a06354", "0x84b7f05eb76a86c7277278753a270ad847ad4be4",
    "0xeff2bb8b77ee77392b37fd977be9679e6da8c09e"]) {
    assert.deepEqual(await discoverRoute(locker(hook, false, 1n, 0n, BASKET_WETH, getAddress(address)),
      { ...v4, token: address }, block), illiquid);
  }
  assert.deepEqual(await discoverRoute(locker(hook, false, 0n), v4, block), illiquid);
  assert.deepEqual(await discoverRoute(locker(toBeHex(99,20)), v4, block), err({status:"unavailable",reason:"UNSUPPORTED_HOOK"}));
  assert.deepEqual(await discoverRoute(locker(hook, true), v4, block), err({status:"retry",reason:"BLOCK_REPLACED"}));
  assert.deepEqual(quotes, []);
  assert.deepEqual(await discoverRoute(locker(hook), v4, block), ok({ positionId:0n, route:{kind:"v4",pools:[
    {currency0:BASKET_WETH,currency1:BASE_USDC,fee:3000,tickSpacing:60,hooks:ZeroAddress},
    {currency0:a,currency1:b,fee:0x800000,tickSpacing:200,hooks:hook},
  ]}}));
  assert.deepEqual(quotes, [[BASE_USDC,BASKET_WETH],[BASKET_WETH,BASE_USDC]]);
});

test("probe failures remove a verified token from fork browse, search and lookup until liquidity recovers", async t => {
  const opened = openClankerIndex(":memory:", earliestDeploymentBlock);
  assert.equal(opened.kind, "ok");
  const index = opened.value;
  const launch = { ...legacy, name: some("Liquidity Test"), symbol: some("LIQ") };
  assert.equal(index.record([launch]).kind, "ok");
  const scope = { deploymentId: "fixture", chainId: 8453 };
  let head = block;
  let rpc = v3Fixture().rpc;
  const sweep = startRouteSweep(index.reader, { reads: {
    forkBlock: block.number, busy: () => false, registered: async () => ok(new Set<string>()), head: async () => ok(head), onChain: async () => ok(true),
    probe: async (entry, local) => {
      const found = await discoverRoute(rpc, entry, local);
      if (found.kind === "ok") return found;
      return err(found.error.status === "failed" ? { status: "retry", reason: "RPC_FAILURE" } : found.error);
    },
  }, onError: error => assert.fail(error.code) });
  t.after(async () => { await sweep.stop(); index.close(); });
  const service = createAssetLoadServiceV2(async () => ok({
    execution: { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "fixture",
      forkBlock: { number: String(block.number - 1), hash: toBeHex(100, 32) } },
    rows: [], dataRevision: "test", createdAtMs: 1,
    sources: [{ source: "clanker", status: "healthy", enumeration: "complete", refresh: "idle",
      fetchedAtMs: some(1), reason: none() }],
  }), { logger: silentLogger, index: { ...index.reader, eligibleRoutes: (_, hints) => sweep.current(hints) } });
  const query = assetDestinationQuery(scope, "clanker");
  async function verify(expected: string[]) {
    for (const search of [token, "LIQ", "Liquidity Test", ""]) {
      const result = decodeAssetLoadHttpResponseV2(await service({ version: 2, kind: "query",
        query: { ...query, filters: { ...query.filters, search } } }));
      assert.equal(result.kind, "ok");
      assert.equal(result.value.status, 200);
      assert.equal(result.value.body.kind, "query");
      assert.deepEqual(result.value.body.snapshot.total, none());
      assert.deepEqual(result.value.body.snapshot.pages[0].rows.map(row => row.identity.address), expected);
    }
    const lookup = decodeAssetLoadHttpResponseV2(await service({ version: 2, kind: "lookup", scope, addresses: [token] }));
    assert.equal(lookup.kind, "ok");
    assert.equal(lookup.value.status, 200);
    assert.equal(lookup.value.body.kind, "lookup");
    assert.deepEqual(lookup.value.body.rows.map(row => row.identity.address), expected);
  }
  await verify([legacy.token]);
  for (const overrides of [{ liquidity: 0n }, { buy: 4_500_000n }, { fail: "sale" }, { sale: 2n }, { fail: "network" }] as const) {
    head = { ...block, hash: toBeHex(BigInt(head.hash) + 1n, 32) };
    rpc = v3Fixture(overrides, head).rpc;
    await verify([]);
  }
  head = block;
  rpc = v3Fixture().rpc;
  await verify([legacy.token]);
});
