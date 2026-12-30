import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { none, ok, some, type AssetLoadQuery, type AssetRow, type AssetSource, type AssetSourceHealth } from "@fusion/catalog-contracts";
import { createAssetLoadService, SNAPSHOT_TTL_MS, SNAPSHOT_LIMIT } from "../../../backend/src/assets/load.js";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import { createAssetLoadHandler } from "../../../backend/src/assets/http.js";
import { apiHeaders, apiListener, proxySettings } from "../../helpers/api-listener.mts";
import { silentLogger } from "../../helpers/log.mts";
import { createAssetLoadProxy } from "../../../frontend/src/fusion/catalog/load-proxy.js";
const missing = { status: "unavailable", reason: "integration-missing" } as const;
const query: AssetLoadQuery = { view: "picker", scope: { chainId: 8453, deploymentId: "base" }, filters: { search: "", sources: ["clanker"] }, sort: "interleaved-discovery" };
function row(index: number, source: AssetSource = "clanker"): AssetRow {
  return { identity: { chainId: 8453, address: `0x${index.toString(16).padStart(40, "0")}` }, execution: { kind: "source-chain" }, classification: source === "fusion" ? "fusion-portfolio" : source === "stocks" ? "stock-token" : "token",
    metadata: { name: `Token ${index}`, symbol: "T", image: none(), creator: none(), createdAtMs: none() }, provenance: [source], valuation: { primary: missing, alternatives: [] }, returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing }, supplyValue: missing, volume24h: missing, holders: missing,
    capabilities: { status: "unverified", deploymentId: "base" }, extension: source === "fusion" ? { kind: "fusion", backing: missing, backingChange7d: missing } : { kind: "none" } };
}
const health = (source: AssetSource): AssetSourceHealth => ({ source, status: "healthy", reason: none(), fetchedAtMs: some(10), enumeration: "complete", refresh: "idle" });
const collection = (rows: AssetRow[], sources = [health("clanker")]) => ({ rows, sources, dataRevision: "same-revision", createdAtMs: 10, execution: { kind: "source-chain" as const } });
for (const count of [0, 49, 50, 51, 149, 150, 151, 350]) test(`asset load fixed buffers and exhaustion for ${count} rows`, async () => {
  const rows = Array.from({ length: count }, (_, i) => row(i));
  const load = createAssetLoadService(async () => ok(collection(rows)));
  const initial = await load({ kind: "initial", query }); assert.equal(initial.status, 200); if (initial.status !== 200) return;
  assert.equal(initial.body.pages.length, Math.max(1, Math.min(3, Math.ceil(count / 50))));
  const received = initial.body.pages.flatMap(page => page.rows);
  let cursor = initial.body.nextCursor;
  while (cursor.kind === "some") {
    const response = await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: cursor.value }); assert.equal(response.status, 200); if (response.status !== 200) return;
    assert.equal(response.body.pages.length, 1); received.push(...response.body.pages.flatMap(page => page.rows)); cursor = response.body.nextCursor;
  }
  assert.equal(received.length, count); assert.equal(new Set(received.map(r => r.identity.address)).size, count);
  for (const page of initial.body.pages) { const replay = await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: page.cursor }); assert.equal(replay.status, 200); if (replay.status === 200) assert.deepEqual(replay.body.pages, [page]); }
});
test("asset snapshots freeze observations, isolate cursors, expire and evict at bounds", async () => {
  let time = 100; const rows = [row(1)];
  const load = createAssetLoadService(async () => ok(collection(rows)), () => time);
  const initial = await load({ kind: "initial", query }); assert.equal(initial.status, 200); if (initial.status !== 200) return;
  const first = initial.body.pages[0]; assert.ok(first);
  rows[0] = row(2);
  const refreshed = await load({ kind: "refresh", query }); assert.equal(refreshed.status, 200); if (refreshed.status !== 200) return;
  assert.notEqual(refreshed.body.snapshotId, initial.body.snapshotId);
  assert.equal((await load({ kind: "continue", snapshotId: refreshed.body.snapshotId, cursor: first.cursor })).status, 409);
  const replay = await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: first.cursor }); if (replay.status !== 200) assert.fail(); assert.deepEqual(replay.body.pages, [first]);
  time += SNAPSHOT_TTL_MS;
  assert.equal((await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: first.cursor })).status, 409);
  const retained = await load({ kind: "initial", query }); if (retained.status !== 200) assert.fail();
  for (let i = 0; i < SNAPSHOT_LIMIT; i++) await load({ kind: "refresh", query });
  assert.equal((await load({ kind: "continue", snapshotId: retained.body.snapshotId, cursor: retained.body.pages[0]?.cursor })).status, 409);
});
test("asset query interleaves external sources before 50 Fusion rows, shares revisions and filters", async () => {
  const rows = [...Array.from({ length: 60 }, (_, i) => row(i, "fusion")), row(100, "clanker"), row(101, "stocks")];
  const sources: AssetSource[] = ["fusion", "clanker", "stocks"];
  const load = createAssetLoadService(async () => ok(collection(rows, sources.map(health))));
  const picker = await load({ kind: "initial", query: { ...query, filters: { search: "", sources } } }); if (picker.status !== 200) assert.fail();
  assert.deepEqual(picker.body.pages[0]?.rows.slice(0, sources.length).map(r => r.provenance[0]), sources);
  const discover = await load({ kind: "initial", query: { ...query, view: "discover", filters: { search: "", sources } } }); if (discover.status !== 200) assert.fail();
  assert.equal(discover.body.dataRevision, picker.body.dataRevision); assert.notEqual(discover.body.snapshotId, picker.body.snapshotId);
  assert.ok(discover.body.pages.flatMap(p => p.rows).every(r => r.classification === "fusion-portfolio"));
  const filtered = await load({ kind: "initial", query: { ...query, filters: { search: "101", sources: ["stocks"] }, sort: "name" } }); if (filtered.status !== 200) assert.fail(); assert.equal(filtered.body.pages[0]?.rows.length, 1);
});
test("asset partial enumeration exhausts materialized data without guessing totals or endless pages", async () => {
  const warning: AssetSourceHealth = { ...health("stocks"), status: "unavailable", reason: some("upstream-failure"), enumeration: "unknown" };
  const load = createAssetLoadService(async () => ok(collection([row(1)], [{ ...health("clanker"), enumeration: "partial" }, warning])));
  const partial = await load({ kind: "initial", query: { ...query, filters: { search: "", sources: ["clanker", "stocks"] } } }); if (partial.status !== 200) assert.fail();
  assert.equal(partial.body.exhausted, true); assert.deepEqual(partial.body.total, none());
  assert.equal((await load({ kind: "initial", query: { ...query, filters: { search: "", sources: ["stocks"] } } })).status, 503);
  assert.equal((await load({ kind: "initial", query: { ...query, scope: { ...query.scope, execution: {} } } })).status, 400);
});
test("native load POST and Next proxy preserve validation, body bounds and credentials isolation", async () => {
  const read = async () => ok(collection([row(1)]));
  const handler = createAssetLoadHandler({ mode: "load", v1: createAssetLoadService(read), v2: createAssetLoadServiceV2(read, { logger: silentLogger }) });
  const server = apiListener({ load: handler }); server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string"); const url = `http://127.0.0.1:${address.port}/api/v1/load`;
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify({ kind: "initial", query }) })).status, 200);
    assert.equal((await fetch(url, { headers: apiHeaders })).status, 404);
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: " ".repeat(20_000) })).status, 413);
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: "{" })).status, 400);
    const proxy = createAssetLoadProxy(async (_url, init) => { assert.equal(init?.credentials, "omit"); assert.equal(new Headers(init?.headers).get("cookie"), null); return fetch(url, init); }, "/api/v1/load", proxySettings);
    const response = await proxy(new Request("http://web/api/v1/load", { method: "POST", body: JSON.stringify({ kind: "initial", query }), headers: { cookie: "secret" } }));
    assert.equal(response.status, 200);
    const invalidProxy = createAssetLoadProxy(async () => Response.json({ invalid: true }), "/api/v1/load", proxySettings);
    assert.equal((await invalidProxy(new Request("http://web/api/v1/load", { method: "POST", body: JSON.stringify({ kind: "initial", query }) }))).status, 503);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
test("asset sorting is deterministic with missing dates last and execution mismatches rejected", async () => {
  const a = row(1), b = row(2), c = row(3);
  a.metadata.name = "Same"; b.metadata.name = "Same"; c.metadata.name = "Alpha";
  a.metadata.createdAtMs = some(100); b.metadata.createdAtMs = some(100);
  const load = createAssetLoadService(async () => ok(collection([c, b, a])));
  const newest = await load({ kind: "initial", query: { ...query, sort: "newest" } }); if (newest.status !== 200) assert.fail();
  assert.deepEqual(newest.body.pages[0]?.rows.map(r => r.identity.address), [a, b, c].map(r => r.identity.address));
  const name = await load({ kind: "initial", query: { ...query, sort: "name" } }); if (name.status !== 200) assert.fail();
  assert.deepEqual(name.body.pages[0]?.rows.map(r => r.identity.address), [c, a, b].map(r => r.identity.address));
  const badScope = createAssetLoadService(async () => ok(collection([{ ...a, capabilities: { status: "unverified", deploymentId: "other" } }])));
  assert.equal((await badScope({ kind: "initial", query })).status, 503);
  const badExecution = createAssetLoadService(async () => ok({ ...collection([a]), execution: { kind: "fork", chainId: 31337, instanceId: "fork", sourceChainId: 8453, forkBlock: { number: "1", hash: `0x${"1".repeat(64)}` } } }));
  assert.equal((await badExecution({ kind: "initial", query })).status, 503);
});

test("trending preserves provider rank through buffering, search, refresh and replay", async () => {
  const rows = Array.from({ length: 151 }, (_, i) => row(i));
  const ranked = [...rows].reverse().map(item => item.identity.address.toLowerCase());
  const source = { ...collection(rows), clankerRanking: ranked };
  const load = createAssetLoadService(async () => ok(source));
  const trendingQuery: AssetLoadQuery = { ...query, sort: "provider-trending" };
  const initial = await load({ kind: "initial", query: trendingQuery });
  if (initial.status !== 200) assert.fail();
  assert.deepEqual(initial.body.pages.map(page => page.rows.length), [50, 50, 50]);
  assert.deepEqual(initial.body.pages.flatMap(page => page.rows.map(item => item.identity.address.toLowerCase())), ranked.slice(0, 150));
  if (initial.body.nextCursor.kind !== "some") assert.fail();
  const next = await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: initial.body.nextCursor.value });
  if (next.status !== 200) assert.fail();
  assert.equal(next.body.pages[0]?.rows[0]?.identity.address.toLowerCase(), ranked[150]);
  source.clankerRanking = [...ranked].reverse();
  const refreshed = await load({ kind: "refresh", query: trendingQuery });
  if (refreshed.status !== 200) assert.fail();
  assert.equal(refreshed.body.pages[0]?.rows[0]?.identity.address, rows[0]?.identity.address);
  const replay = await load({ kind: "continue", snapshotId: initial.body.snapshotId, cursor: initial.body.pages[0]?.cursor });
  if (replay.status !== 200) assert.fail();
  assert.deepEqual(replay.body.pages[0], initial.body.pages[0]);
  const searched = await load({ kind: "initial", query: { ...trendingQuery, filters: { ...query.filters, search: "Token 150" } } });
  if (searched.status !== 200) assert.fail();
  assert.equal(searched.body.pages[0]?.rows[0]?.metadata.name, "Token 150");
  assert.equal((await load({ kind: "initial", query: { ...trendingQuery, filters: { search: "", sources: ["stocks"] } } })).status, 400);
});

test("trending endpoint validates scope and isolates continuation from normal load", async () => {
  const read = async () => ok({ ...collection([row(2), row(1), row(3, "stocks")], [health("clanker"), health("stocks")]),
    clankerRanking: [row(2).identity.address, row(1).identity.address] });
  const normal = createAssetLoadService(read);
  const trending = createAssetLoadHandler({ mode: "trending", v1: createAssetLoadService(read) });
  const load = createAssetLoadHandler({ mode: "load", v1: normal, v2: createAssetLoadServiceV2(read, { logger: silentLogger }) });
  const server = apiListener({ load, trending });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/v1/assets/trending`;
    assert.equal((await fetch(url, { headers: apiHeaders })).status, 404);
    const request = { kind: "initial", query: { ...query, sort: "provider-trending" } };
    const response = await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify(request) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.pages[0].rows, [row(2), row(1)]);
    const scoped = (sources: AssetSource[]) => ({ ...request, query: { ...request.query, filters: { search: "", sources } } });
    const mixed = await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify(scoped(["clanker", "stocks"])) });
    assert.equal(mixed.status, 200);
    assert.deepEqual((await mixed.json()).pages[0].rows, [row(2), row(3, "stocks"), row(1)]);
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify(scoped(["clanker", "fusion"])) })).status, 400);
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify(scoped(["stocks"])) })).status, 400);
    assert.equal((await normal({ kind: "continue", snapshotId: body.snapshotId, cursor: body.pages[0].cursor })).status, 409);
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify({ kind: "initial", query }) })).status, 400);
    const ordinary = await normal({ kind: "initial", query });
    if (ordinary.status !== 200) assert.fail();
    assert.equal((await fetch(url, { method: "POST", headers: apiHeaders, body: JSON.stringify({ kind: "continue", snapshotId: ordinary.body.snapshotId, cursor: ordinary.body.pages[0]?.cursor }) })).status, 409);
    let targetPath = "";
    const proxy = createAssetLoadProxy(async (target, init) => { targetPath = new URL(String(target)).pathname; return trending(new Request(url, init)); }, "/api/v1/assets/trending", proxySettings);
    assert.equal((await proxy(new Request(url, { method: "POST", body: JSON.stringify(request) }))).status, 200);
    assert.equal(targetPath, "/api/v1/assets/trending");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
