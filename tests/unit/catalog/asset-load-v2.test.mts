import { once } from "node:events";
import { createCatalogServer } from "../../../backend/src/http.js";
import { createAssetLoadService } from "../../../backend/src/assets/load.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ASSET_DESTINATIONS, assetDestinationQuery, decodeAssetLoadHttpResponseV2, decodeAssetLoadResponseV2, err, none, ok, some,
  type AssetLoadQuery, type AssetLoadRequestV2, type AssetLoadWireResponseV2, type AssetRow, type AssetSource, type AssetSourceHealth,
} from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2, type AssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import { createAssetLoadHandler } from "../../../backend/src/assets/http.js";
import { createAssetLoadProxy } from "../../../frontend/src/fusion/catalog/load-proxy.js";
import type { AssetCollection, CollectionRead } from "../../../backend/src/assets/collection.js";
import { SNAPSHOT_TTL_MS } from "../../../backend/src/assets/load.js";

const scope = { chainId: 8453, deploymentId: "base" };
const query = assetDestinationQuery(scope, "clanker");
const bootstrap = { version: 2, kind: "bootstrap", scope } as const;
const address = (i: number) => '0x' + i.toString(16).padStart(40, "0");
const missing = { status: "unavailable", reason: "integration-missing" } as const;
function row(i: number, source: AssetSource = "clanker"): AssetRow {
  return { identity: { chainId: 8453, address: address(i) }, execution: { kind: "source-chain" },
    classification: source === "fusion" ? "fusion-portfolio" : source === "stocks" ? "stock-token" : "token",
    metadata: { name: "Asset " + i, symbol: "C", image: none(), creator: none(), createdAtMs: none() }, provenance: [source],
    valuation: { primary: missing, alternatives: [] }, returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing },
    supplyValue: missing, volume24h: missing, holders: missing, capabilities: { status: "unverified", deploymentId: "base" },
    extension: source === "fusion" ? { kind: "fusion", backing: missing, backingChange7d: missing } : { kind: "none" } };
}
function health(source: AssetSource): AssetSourceHealth {
  return { source, status: "healthy", reason: none(), fetchedAtMs: some(10), enumeration: "complete", refresh: "idle" };
}
function data(rows: AssetRow[], revision = "first"): AssetCollection {
  return { rows, dataRevision: revision, createdAtMs: 10, execution: { kind: "source-chain" },
    sources: assetDestinationQuery(scope, "all").filters.sources.map(health),
    clankerRanking: rows.filter(r => r.provenance.includes("clanker")).reverse().map(r => r.identity.address) };
}
async function load(service: AssetLoadServiceV2, request: AssetLoadRequestV2) {
  const decoded = decodeAssetLoadHttpResponseV2(await service(request));
  if (decoded.kind === "error") assert.fail(JSON.stringify(decoded.error));
  if (decoded.value.status !== 200) assert.fail(JSON.stringify(decoded.value.body));
  assert.equal(decoded.value.body.kind, request.kind);
  return decoded.value.body;
}
async function first(service: AssetLoadServiceV2, query: AssetLoadQuery) {
  const result = await load(service, { version: 2, kind: "query", query });
  if (result.kind !== "query") assert.fail();
  return result.snapshot;
}

test("v2 bootstrap delivers fixed, shared destinations and rejects corrupt dictionaries", async () => {
  const all = data([...Array.from({ length: 151 }, (_, i) => row(i, "fusion")), row(200), row(201), row(300, "bankr"), row(400, "stocks")]);
  const service = createAssetLoadServiceV2(async () => ok(all));
  const raw = await service(bootstrap);
  if (raw.status !== 200 || raw.body.kind !== "bootstrap") assert.fail();
  type Initial = Extract<AssetLoadWireResponseV2, { kind: "bootstrap" }>;
  assert.equal(Object.keys(raw.body.dictionary).length, 154);
  assert.equal(raw.body.destinations.selected.status, "local");
  assert.deepEqual(raw.body.hydration, none());
  for (const name of ASSET_DESTINATIONS) {
    const dest: Initial["destinations"][typeof name] = raw.body.destinations[name];
    if (dest.status !== "ready") assert.fail();
    assert.equal(dest.snapshot.pages.length, name === "discover" ? 3 : 1);
    assert.equal(dest.snapshot.version, 2);
    assert.deepEqual(dest.snapshot.policy, { pageSize: 50, bootstrapPages: name === "discover" ? 3 : 1, lookaheadPages: 3 });
  }
  const decoded = decodeAssetLoadResponseV2(raw.body);
  if (decoded.kind === "error" || decoded.value.kind !== "bootstrap") assert.fail();
  const trending = decoded.value.destinations.trending;
  if (trending.status !== "ready") assert.fail();
  assert.deepEqual(trending.snapshot.pages[0].rows.map(r => r.identity.address), [address(201), address(200)]);
  for (const change of ["missing", "scope", "duplicate", "cycle", "gap", "other query"]) {
    const altered: Initial = structuredClone(raw.body);
    const entry = altered.destinations.discover;
    if (entry.status !== "ready") assert.fail();
    const snapshot = entry.snapshot, [a, b] = snapshot.pages;
    switch (change) {
      case "missing": delete altered.dictionary[a.refs[0]]; break;
      case "scope": altered.scope.deploymentId = "wrong"; break;
      case "duplicate": a.refs[1] = a.refs[0]; break;
      case "cycle": snapshot.nextCursor = some(a.cursor); break;
      case "gap": b.index = 7; break;
      case "other query": snapshot.query.sort = "name"; break;
    }
    assert.equal(decodeAssetLoadResponseV2(altered).kind, "error", change);
  }
});

test("v2 hydrates delayed sources once, preserving healthy destinations and scope during failures", async () => {
  const slow = Promise.withResolvers<Awaited<ReturnType<CollectionRead>>>();
  const calls: string[] = [];
  let time = 100;
  const service = createAssetLoadServiceV2(async (_scope, sources) => {
    calls.push(String(sources));
    if (sources?.includes("bankr")) return slow.promise;
    if (sources?.includes("stocks")) return err({ code: "ASSETS_UNAVAILABLE", sources: [{ ...health("stocks"), status: "unavailable" }] });
    return ok(data([row(1, "fusion"), row(2)]));
  }, () => time, { readinessMs: 5, deadlineMs: 2_000 });
  const initial = await load(service, bootstrap);
  if (initial.kind !== "bootstrap" || initial.hydration.kind !== "some") assert.fail();
  assert.equal(initial.destinations.discover.status, "ready");
  assert.equal(initial.destinations.all.status, "pending");
  assert.equal(initial.destinations.stocks.status, "failed");
  assert.equal(calls.filter(c => c === "clanker").length, 1);
  assert.equal(calls.filter(c => c === "fusion").length, 1);
  const request = { version: 2, kind: "hydrate", scope, token: initial.hydration.value.token } as const;
  assert.equal((await service({ ...request, scope: { ...scope, deploymentId: "other" } })).status, 409);
  slow.resolve(ok(data([row(1, "fusion"), row(2), row(3, "bankr")], "resolved")));
  await new Promise<void>(resolve => setImmediate(resolve));
  const completed = await load(service, request);
  if (completed.kind !== "hydrate") assert.fail();
  assert.equal(completed.destinations.bankr.status, "ready");
  assert.deepEqual(completed.hydration, none());
  assert.deepEqual(completed.destinations.discover, initial.destinations.discover);
  time += SNAPSHOT_TTL_MS;
  assert.equal((await service(request)).status, 409);
});

test("v2 stale cursors recover by neighbor at the correct batch after expiry or restart", async () => {
  let time = 100;
  const rows = Array.from({ length: 1001 }, (_, i) => row(i));
  const read: CollectionRead = async () => ok(data(rows));
  const service = createAssetLoadServiceV2(read, () => time);
  const initial = await first(service, query);
  if (initial.nextCursor.kind !== "some") assert.fail();
  const request = { version: 2, kind: "continue", query, snapshotId: initial.snapshotId, cursor: initial.nextCursor.value, count: 3 } as const;
  const result = await load(service, request);
  if (result.kind !== "continue") assert.fail();
  assert.deepEqual(result.snapshot.pages.map(p => p.index), [1, 2, 3]);
  assert.deepEqual(result.snapshot.previousCursor, some(initial.pages[0].cursor));
  assert.equal((await service({ ...request, count: 4 })).status, 400);
  assert.equal((await service({ ...request, query: { ...query, sort: "name" } })).status, 409);
  const restarted = createAssetLoadServiceV2(read);
  assert.equal((await restarted(request)).status, 409);
  time += SNAPSHOT_TTL_MS;
  assert.equal((await service(request)).status, 409);
  const refresh = await load(restarted, { version: 2, kind: "refresh", query, anchors: [address(2000), address(1000), address(0)] });
  if (refresh.kind !== "refresh" || refresh.snapshot.previousCursor.kind !== "some") assert.fail();
  assert.equal(refresh.snapshot.pages[0].index, 20);
  assert.equal(refresh.snapshot.pages[0].rows.length, 1);
  const back = await load(restarted, { ...request, snapshotId: refresh.snapshot.snapshotId, cursor: refresh.snapshot.previousCursor.value, count: 1 });
  if (back.kind !== "continue") assert.fail();
  assert.equal(back.snapshot.pages[0].index, 19);
  assert.deepEqual(back.snapshot.nextCursor, some(refresh.snapshot.pages[0].cursor));
  assert.notEqual(back.epoch, result.epoch);
});

test("v2 bounded watch updates survive missed revisions and preserve ordered snapshot observations", async () => {
  const current = data([row(1), row(2), row(3)]);
  const service = createAssetLoadServiceV2(async () => ok(current));
  const trending = assetDestinationQuery(scope, "trending");
  const snapshot = await first(service, trending);
  const request = { version: 2 as const, kind: "check" as const, query: trending, snapshotId: snapshot.snapshotId,
    dataRevision: snapshot.dataRevision, orderRevision: snapshot.orderRevision, addresses: [address(2)] };
  const unchanged = await load(service, request);
  if (unchanged.kind !== "check") assert.fail();
  assert.equal(unchanged.status, "unchanged");
  assert.deepEqual(unchanged.rows, []);
  current.dataRevision = "third";
  current.rows[1].holders = { status: "available", value: { count: "0", methodology: "positive-balance-addresses" },
    context: { source: "clanker", fetchedAtMs: 20, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } } };
  const metrics = await load(service, request);
  if (metrics.kind !== "check") assert.fail();
  assert.equal(metrics.status, "metrics");
  assert.deepEqual(metrics.rows, [current.rows[1]]);
  assert.equal(metrics.orderRevision, snapshot.orderRevision);
  assert.ok(metrics.sequence > unchanged.sequence);
  current.dataRevision = "fourth";
  current.clankerRanking?.reverse();
  const replacement = await load(service, { ...request, dataRevision: metrics.dataRevision });
  if (replacement.kind !== "check") assert.fail();
  assert.equal(replacement.status, "replacement");
  assert.notEqual(replacement.orderRevision, snapshot.orderRevision);
  const replay = await load(service, { version: 2, kind: "continue", snapshotId: snapshot.snapshotId, query: trending, cursor: snapshot.pages[0].cursor, count: 1 });
  if (replay.kind !== "continue") assert.fail();
  assert.deepEqual(replay.snapshot.pages, snapshot.pages);
  assert.equal((await service({ ...request, addresses: Array.from({ length: 51 }, (_, i) => address(i)) })).status, 400);
  assert.equal((await service({ ...request, addresses: [address(999)] })).status, 409);
  assert.equal((await service({ ...request, dataRevision: "unknown" })).status, 409);
});

test("v2 lookup limits requested identities through the POST handler and same-origin proxy", async () => {
  const records = data([row(1), row(2), row(3)]);
  const hints = [1, 2].map(i => ({ token: address(i), factory: address(900), txHash: "0x" + "a".repeat(64) }));
  const service = createAssetLoadServiceV2(async (_scope, _sources, addresses) => {
    assert.deepEqual(addresses, [address(3), address(1), address(4)]);
    return ok({ ...records, launchHints: hints });
  });
  const handler = createAssetLoadHandler(undefined, "load", service);
  const proxy = createAssetLoadProxy(async (url, init) => handler(new Request(url, init)));
  const send = (addresses: string[]) => proxy(new Request("http://example/api/v1/load", { method: "POST",
    body: JSON.stringify({ version: 2, kind: "lookup", scope, addresses }) }));
  const result = await send([address(3), address(1), address(4)]);
  assert.equal(result.status, 200);
  const body = decodeAssetLoadResponseV2(await result.json());
  if (body.kind !== "ok" || body.value.kind !== "lookup") assert.fail();
  assert.deepEqual(body.value.rows.map(r => r.identity.address), [address(3), address(1)]);
  assert.deepEqual(body.value.launchHints, [hints[0]]);
  assert.equal((await send([address(1), address(1)])).status, 400);
  assert.equal((await send(Array.from({ length: 11 }, (_, i) => address(i)))).status, 400);
});

test("v2 stops hydration at its work deadline and ignores late completions", async () => {
  const wait = Promise.withResolvers<Awaited<ReturnType<CollectionRead>>>();
  let time = 0;
  const service = createAssetLoadServiceV2(async () => wait.promise, () => time, { readinessMs: 5, deadlineMs: 100 });
  const initial = await load(service, bootstrap);
  if (initial.kind !== "bootstrap" || initial.hydration.kind !== "some") assert.fail();
  const request = { version: 2, kind: "hydrate", scope, token: initial.hydration.value.token } as const;
  time = 101;
  const expired = await load(service, request);
  if (expired.kind !== "hydrate") assert.fail();
  assert.deepEqual(expired.hydration, none());
  for (const name of ASSET_DESTINATIONS) assert.equal(expired.destinations[name].status, "failed");
  wait.resolve(ok(data([row(1)])));
  await new Promise<void>(resolve => setImmediate(resolve));
  const late = await load(service, request);
  if (late.kind !== "hydrate") assert.fail();
  assert.deepEqual(late.destinations, expired.destinations);
});

test("v2 binds empty snapshots and revision checks to their execution context", async () => {
  const current = data([]);
  current.execution = { kind: "fork", chainId: 31337, sourceChainId: 8453,
    instanceId: "original", forkBlock: { number: "1", hash: "0x" + "1".repeat(64) } };
  const service = createAssetLoadServiceV2(async () => ok(current));
  const initial = await first(service, query);
  assert.deepEqual(initial.execution, current.execution);
  const raw = await service({ version: 2, kind: "query", query });
  if (raw.status !== 200 || raw.body.kind !== "query") assert.fail();
  const { execution, ...invalid } = raw.body.snapshot;
  assert.equal(decodeAssetLoadResponseV2({ ...raw.body, snapshot: invalid }).kind, "error");
  current.execution.instanceId = "replacement";
  assert.equal((await service({ version: 2, kind: "check", query, snapshotId: initial.snapshotId, dataRevision: initial.dataRevision,
    orderRevision: initial.orderRevision, addresses: [] })).status, 409);
  current.rows = [row(1)];
  assert.equal((await service({ version: 2, kind: "query", query })).status, 503);
});


test("real Node listener and Next proxy preserve both versions, bounded continuation and endpoint isolation", async () => {
  let time = 100;
  const read: CollectionRead = async requested => requested.deploymentId === scope.deploymentId && requested.chainId === scope.chainId
    ? ok(data(Array.from({ length: 251 }, (_, i) => row(i)))) : err({ code: "UNSUPPORTED_DEPLOYMENT" });
  const current = createAssetLoadServiceV2(read, () => time);
  const handler = createAssetLoadHandler(createAssetLoadService(read, () => time), "load", current);
  const trending = createAssetLoadHandler(createAssetLoadService(read, () => time), "trending");
  const server = createCatalogServer(undefined, handler, trending);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const location = server.address();
    assert.ok(location && typeof location !== "string");
    const origin = `http://127.0.0.1:${location.port}`;
    const proxy = createAssetLoadProxy(async (target, init) => {
      assert.equal(init?.credentials, "omit");
      assert.equal(new Headers(init?.headers).has("cookie"), false);
      return fetch(new URL(new URL(String(target)).pathname, origin), init);
    });
    const send = (input: unknown) => proxy(new Request(`${origin}/api/v1/load`, {
      method: "POST", body: JSON.stringify(input), headers: { cookie: "private" },
    }));
    assert.equal((await send({ kind: "initial", query })).status, 200);
    assert.equal((await send({ ...bootstrap, scope: { ...scope, deploymentId: "unknown" } })).status, 400);
    assert.equal((await send({ ...bootstrap, scope: { ...scope, chainId: 1 } })).status, 400);
    assert.equal((await send({ ...bootstrap, extra: "x".repeat(17_000) })).status, 400);
    const response = await send({ version: 2, kind: "query", query });
    assert.equal(response.status, 200);
    const initial = decodeAssetLoadResponseV2(await response.json());
    if (initial.kind !== "ok" || initial.value.kind !== "query") assert.fail();
    const snapshot = initial.value.snapshot;
    if (snapshot.nextCursor.kind !== "some") assert.fail();
    const continuation = { version: 2, kind: "continue", query, snapshotId: snapshot.snapshotId,
      cursor: snapshot.nextCursor.value, count: 1 };
    for (const count of [1, 2, 3]) {
      const result = decodeAssetLoadResponseV2(await (await send({ ...continuation, count })).json());
      if (result.kind !== "ok" || result.value.kind !== "continue") assert.fail();
      assert.equal(result.value.snapshot.pages.length, count);
      assert.deepEqual(result.value.snapshot.pages.map(page => page.index), Array.from({ length: count }, (_, i) => i + 1));
    }
    assert.equal((await send({ ...continuation, count: 4 })).status, 400);
    assert.equal((await send({ ...continuation, query: { ...query, sort: "name" } })).status, 409);
    assert.equal((await send({ kind: "continue", snapshotId: snapshot.snapshotId, cursor: snapshot.pages[0]?.cursor })).status, 409);
    assert.equal((await fetch(`${origin}/api/v1/assets/trending`, { method: "POST", body: JSON.stringify(continuation) })).status, 400);
    const searched = decodeAssetLoadResponseV2(await (await send({ version: 2, kind: "query",
      query: { ...query, filters: { ...query.filters, search: "Asset 250" } } })).json());
    if (searched.kind !== "ok" || searched.value.kind !== "query") assert.fail();
    assert.deepEqual(searched.value.snapshot.pages[0]?.rows.map(item => item.identity.address), [address(250)]);
    const mismatchedProxy = createAssetLoadProxy(async () => Response.json(await (await send({ version: 2, kind: "query", query })).json()));
    assert.equal((await mismatchedProxy(new Request(`${origin}/api/v1/load`, { method: "POST", body: JSON.stringify(bootstrap) }))).status, 503);
    time += SNAPSHOT_TTL_MS;
    assert.equal((await send(continuation)).status, 409);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
