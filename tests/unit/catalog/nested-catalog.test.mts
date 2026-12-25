import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { id, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import { z } from "zod";
import { nestedCatalogResponseSchema, ok, some, none, validateBasketDraft, type NestedCatalogRequest } from "@fusion/catalog-contracts";
import { integer, linkParents, sum, usdc, valueVault, type VaultSpot } from "../../../backend/src/assets/spotBacking.ts";
import { catalogPage, createNestedCatalogService } from "../../../backend/src/assets/nestedCatalog.ts";
import { createFusionReader } from "../../../backend/src/assets/fusion.ts";
import { probeChild } from "../../../backend/src/assets/childProbe.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { vaultFixture } from "./fixtures/vault.mts";

const addr = (n: number) => toBeHex(n, 20);
const block = { number: "1", hash: toBeHex(10, 32) };
const token = (amount: number, id = 8) => ({ kind: "token" as const, address: addr(id),
  quantity: BigInt(amount), value: integer(BigInt(amount) * 1000000n) });
const child: VaultSpot = { name: "MUI", address: addr(1), supply: 1000n, legs: 1, depth: 0,
  positions: [token(960), { ...token(40,9), kind: "cash" }] };
function parent(shares: bigint, id = 2): VaultSpot {
  return { name: "Parent " + id, address: addr(id), supply: 200n, legs: 2, depth: 1,
    positions: [token(600), { kind: "child", quantity: shares, address: child.address }] };
}
function ownership(supply: bigint, shares: bigint) {
  const registry = new Map([{ ...child, supply }, parent(shares), parent(100n,3)].map(v => [v.address, v]));
  const baskets = new Map([...registry.values()].map(v => {
    const { basket } = valueVault(v, registry, block);
    assert.ok(basket);
    return [v.address, { name: v.name, basket }] as const;
  }));
  linkParents(baskets);
  return baskets.get(child.address)?.basket.parents.map(p => [p.address, p.ownershipPercent]);
}
test("tracked shares determine reverse ownership and disappear at zero", () => {
  assert.deepEqual(ownership(1000n,250n), [[addr(2), some("25.0")], [addr(3), some("10.0")]]);
  assert.deepEqual(ownership(750n,0n), [[addr(3), some("13.333333333333333333")]]);
});
test("spot valuation includes retained cash once and excludes duplicated ownership from platform TVL", () => {
  const c = valueVault(child, new Map(), block);
  const p = valueVault(parent(250n), new Map([[child.address, child]]), block);
  assert.equal(usdc(p.total), "850.0");
  assert.deepEqual(p.basket?.holdings[1].valueUsdc, some("250.0"));
  assert.equal(usdc(sum([c.direct,p.direct])), "1600.0");
  for (const supply of [0n, undefined]) {
    const partial = valueVault(parent(250n), new Map([[child.address, { ...child, supply }]]), block);
    assert.deepEqual(partial.basket?.holdings[1].valueUsdc, none());
    assert.deepEqual(partial.basket?.holdings[0].currentPercent, none());
  }
});
test("overlap groups 10 percentage points directly and 6 through the child, rejecting cycles and false leg counts", () => {
  const c = { ...child, legs: 2, positions: [token(200),token(800,7)] };
  const p = { ...parent(300n), legs: 4, positions: [token(100), token(600,9), parent(300n).positions[1]] };
  const registry = new Map([[child.address,c]]);
  const aapl = valueVault(p, registry, block).basket?.exposure[0];
  assert.deepEqual(aapl?.currentPercent, some("16.0"));
  assert.deepEqual(aapl?.sources.map(s => s.percentagePoints), [some("10.0"),some("6.0")]);
  assert.equal(valueVault({ ...p, legs: 3 }, registry, block).basket, undefined);
  assert.equal(valueVault(p, new Map([[child.address, p]]), block).basket, undefined);
});
test("draft counts repeated underlying legs independently and enforces leaf depth and weights", () => {
  const entries = Array.from({ length: 8 }, (_,i) => ({ address: addr(i+1), depth: 0, weightBps: 1250,
    kind: i ? "token" : "child", executionLegs: i ? 1 : 10 }));
  assert.deepEqual(validateBasketDraft(entries), { kind:"ok", value:{ executionLegs:17 } });
  for (const patch of [{depth:1}, {weightBps:0}, {address:addr(1)}, {kind:"child",executionLegs:5}]) {
    assert.equal(validateBasketDraft(entries.map((e,i) => i === 1 ? {...e,...patch} : e)).kind,"error");
  }
});
const rpcRequest = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
test("a basket page logs why a basket's eligibility or the whole page couldn't be read", async (t) => {
  const { manifest, provider, child } = vaultFixture();
  const simulate = id("simulate(bytes)").slice(0, 10);
  let failing: "simulate" | "blocks" = "simulate";
  async function answer({ method, params }: z.infer<typeof rpcRequest>): Promise<unknown> {
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_getCode") return provider.getCode(String(params[0]), Number(params[1]));
    if (method === "eth_getLogs") return provider.getLogs(z.object({ address: z.string() }).parse(params[0]));
    if (method === "eth_call") {
      const call = z.object({ to: z.string(), data: z.string() }).parse(params[0]);
      if (call.data.startsWith(simulate) && failing === "simulate") throw new Error("simulation refused");
      return provider.call({ ...call, blockTag: Number(params[1]) });
    }
    if (method !== "eth_getBlockByNumber") return provider.send(method, params);
    if (failing === "blocks") throw new Error("blocks refused");
    const found = await provider.getBlock(params[0] === "latest" ? "latest" : Number(params[0]));
    assert.ok(found);
    return { ...found, parentHash: ZeroHash, nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x0", gasUsed: "0x0",
      miner: ZeroAddress, extraData: "0x", baseFeePerGas: null, transactions: [] };
  }
  const server = createServer(async (request, response) => {
    const body: unknown = JSON.parse(await text(request));
    const calls = z.array(rpcRequest).parse([body].flat());
    const replies = await Promise.all(calls.map(call => answer(call).then(
      result => ({ jsonrpc: "2.0", id: call.id, result }),
      (error: Error) => ({ jsonrpc: "2.0", id: call.id, error: { code: -32603, message: error.message } }))));
    response.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const directory = await mkdtemp(join(tmpdir(), "nested-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "deployment.json");
  await writeFile(file, JSON.stringify(manifest));
  const { logger, lines } = recordedLog();
  const service = createNestedCatalogService(backendSettings({ RPC_URL: `http://127.0.0.1:${address.port}`,
    DEMO_INDEXED_PRESET: "1", FUSION_BASE_FORK_FILE: "/demo/fork.json", FUSION_DEPLOYMENT_FILE: file }), basePin, logger);
  const request: NestedCatalogRequest = { kind: "picker", factory: manifest.contracts.factory, draftKey: "fixture",
    selected: [child], search: "", composition: "all", offset: 0, limit: 1 };

  const page = await service(request);
  assert.equal(page.status, 200, JSON.stringify(lines));
  const { selected, coverage } = nestedCatalogResponseSchema.parse(page.body);
  assert.deepEqual([selected, coverage], [[{ address: child, reason: "unknown" }], "partial"]);
  const partial = lines.filter(line => line.event === "catalog.admission.partial");
  assert.equal(partial.length, 1);
  const { error, ...fields } = partial[0];
  assert.deepEqual(fields, { level: "warn", event: "catalog.admission.partial", factory: manifest.contracts.factory, count: 1, vault: child });
  assert.match(JSON.stringify(error), /missing revert data/);

  lines.length = 0;
  failing = "blocks";
  assert.deepEqual(await service(request), { status: 503, body: { code: "UNAVAILABLE" } });
  assert.deepEqual(lines.map(({ level, event, kind }) => ({ level, event, kind })),
    [{ level: "warn", event: "catalog.nested.failed", kind: "picker" }]);
  assert.match(JSON.stringify(lines[0].error), /could not coalesce error/);
});
test("fixture V6 preview admission requires funded round trip, owning factory and capacity before pagination", async () => {
  const { manifest, provider, state, child, parent } = vaultFixture();
  assert(manifest.executionVersion === 6);
  const snapshot = await createFusionReader(manifest,provider,{ pin: basePin, logger: silentLogger })(undefined,"metrics");
  assert.equal(snapshot.kind,"ok");
  const { rows, checkpoint } = snapshot.value;
  assert.ok(checkpoint);
  const leaf = rows.find(r => r.identity.address === child);
  assert.ok(leaf);
  const probe = () => probeChild(leaf,{ manifest,provider,block:checkpoint,count:1,signal:AbortSignal.timeout(1000) });
  assert.deepEqual(await probe(),ok("eligible"));
  state.funded = false;
  assert.deepEqual(await probe(),ok("unavailable"));
  assert.equal(state.probes,1);
  state.funded = true;
  state.received = 0n;
  assert.deepEqual(await probe(),ok("unknown"));
  const q: NestedCatalogRequest = { kind:"picker", factory:manifest.contracts.factory, draftKey:"fixture",
    selected:[], search:"", composition:"all",offset:0,limit:1 };
  const page = (patch: Partial<NestedCatalogRequest>) => nestedCatalogResponseSchema.parse(
    catalogPage({...q,...patch},snapshot.value,new Map([[child,"eligible"]]),new Set()).body);
  for (const search of ["","Portfolio","leaf",child]) assert.equal(page({search}).rows[0].identity.address,child);
  for (const search of [parent,"0x12","AAPLc"]) assert.equal(page({search}).total,0);
  assert.equal(page({selected:[child]}).total,0);
  const mixed = page({kind:"markets",composition:"nested"});
  assert.equal(mixed.rows[0].identity.address,parent);
  assert.equal(mixed.platformTvlUsdc,"19.5");
  assert.equal(page({kind:"markets",composition:"standard"}).total,2);
  assert.equal(page({kind:"markets",block:mixed.block,offset:1}).rows.length,1);
  assert.equal(nestedCatalogResponseSchema.safeParse({...mixed,block}).success,false);
  assert.equal((await createNestedCatalogService(backendSettings(), basePin, silentLogger)({})).status,400);

  const tied = structuredClone(leaf), missing = structuredClone(leaf);
  tied.identity.address = addr(78);
  missing.identity.address = addr(79);
  assert.equal(missing.extension.kind,"fusion");
  missing.extension.backing = {status:"unavailable",reason:"incomplete-valuation"};
  missing.valuation.primary = {status:"unavailable",reason:"incomplete-valuation"};
  const candidates = [missing,leaf,tied];
  const admitted = new Map(candidates.map(row => [row.identity.address,"eligible"] as const));
  const ranking = [0,1,2].map(offset => {
    const response = catalogPage({...q,offset,block:mixed.block},{...snapshot.value,rows:candidates},admitted,new Set());
    return nestedCatalogResponseSchema.parse(response.body).rows[0].identity.address;
  });
  assert.deepEqual(ranking,[addr(78),child,addr(79)]);
  const ten = structuredClone(leaf);
  assert.equal(ten.extension.kind,"fusion");
  assert.ok(ten.extension.basket);
  ten.extension.basket.executionLegs = 10;
  ten.extension.basket.holdings = Array.from({length:10},(_,i) => ({ ...tokenHolding(leaf), address:addr(500+i) }));
  function tokenHolding(source: typeof ten) {
    assert.equal(source.extension.kind,"fusion");
    assert.ok(source.extension.basket);
    return source.extension.basket.holdings[0];
  }
  const other = structuredClone(ten);
  other.identity.address = addr(78);
  const stocks = Array.from({ length:7 },(_,i) => addr(500+i));
  const forDraft = (selected: string[]) => nestedCatalogResponseSchema.parse(
    catalogPage({...q,selected},{...snapshot.value,rows:[ten,other]},admitted,new Set(stocks)).body);
  assert.equal(forDraft(stocks).total,2);
  assert.equal(forDraft([...stocks,addr(78)]).total,0);
  assert.equal(forDraft(stocks).total,2);
});
