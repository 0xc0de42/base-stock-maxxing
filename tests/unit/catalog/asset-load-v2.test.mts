import { once } from "node:events";
import { createCatalogServer } from "../../../backend/src/http/server.js";
import { createAssetLoadService } from "../../../backend/src/assets/load.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ASSET_DESTINATIONS, assetDestinationQuery, decodeAssetLoadRequestV2, decodeAssetLoadHttpResponseV2, decodeAssetLoadResponseV2, err, none, ok, some,
  type AssetLoadQuery, type AssetLoadRequestV2, type AssetLoadWireResponseV2, type AssetRow, type AssetSource, type AssetSourceHealth,
} from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2, type AssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import { createAssetLoadHandler } from "../../../backend/src/assets/http.js";
import { createAssetLoadProxy } from "../../../frontend/src/fusion/catalog/load-proxy.js";
import { createAssetCollection, type AssetCollection, type CollectionRead } from "../../../backend/src/assets/collection.js";
import { decodeCandidate } from "../../../backend/src/catalog/providers.js";
import { normalizeCatalog } from "../../../backend/src/assets/normalize.js";
import { SNAPSHOT_TTL_MS } from "../../../backend/src/assets/load.js";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { localSettings } from "../../helpers/frontend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";

const scope = { chainId: 8453, deploymentId: "base" };
const query = assetDestinationQuery(scope, "clanker");
const bootstrap = { version: 2, kind: "bootstrap", scope } as const;
const address = (i: number) => '0x' + i.toString(16).padStart(40, "0");
const missing = { status: "unavailable", reason: "integration-missing" } as const;
// Snapshots expire by the wall clock, which jumps when the machine sleeps during a run.
const fixedClock = { logger: silentLogger, now: () => 100 };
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

async function check(service: AssetLoadServiceV2, snapshot: Awaited<ReturnType<typeof first>>, addresses: string[],
  dataRevision = snapshot.dataRevision) {
  const response = await load(service, { version: 2, kind: "check", query: snapshot.query, snapshotId: snapshot.snapshotId,
    orderRevision: snapshot.orderRevision, dataRevision, addresses });
  if (response.kind !== "check") assert.fail();
  return response;
}

test("v2 bootstrap delivers fixed, shared destinations and rejects corrupt dictionaries", async () => {
  const all = data([...Array.from({ length: 151 }, (_, i) => row(i, "fusion")), row(200), row(201), row(400, "stocks")]);
  const service = createAssetLoadServiceV2(async () => ok(all), fixedClock);
  const raw = await service(bootstrap);
  if (raw.status !== 200 || raw.body.kind !== "bootstrap") assert.fail();
  type Initial = Extract<AssetLoadWireResponseV2, { kind: "bootstrap" }>;
  assert.equal(Object.keys(raw.body.dictionary).length, 153);
  assert.equal(raw.body.destinations.selected.status, "local");
  assert.equal(decodeAssetLoadResponseV2({ ...raw.body, destinations: {
    ...raw.body.destinations, bankr: { status: "pending" },
  } }).kind, "error");
  assert.equal(decodeAssetLoadRequestV2({ version: 2, kind: "query",
    query: { ...query, filters: { search: "", sources: ["clanker", "bankr"] } } }).kind, "error");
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
  assert.deepEqual(trending.snapshot.query.filters.sources, ["clanker", "stocks"]);
  assert.deepEqual(trending.snapshot.pages[0].rows.map(r => r.identity.address), [address(201), address(400), address(200)]);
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

test("v2 Trending keeps Clanker ranks and alternates unique cStocks in ticker order before paging", async () => {
  const stocks = [row(81, "stocks"), row(82, "stocks"), row(83, "stocks"), row(84, "stocks")];
  stocks[0].metadata.symbol = "TSLAc";
  stocks[1].metadata.symbol = "NVDAc";
  stocks[2].metadata.symbol = "nvdac";
  stocks[3].metadata.symbol = "AAPLc";
  stocks[3].provenance.push("clanker");
  const tokens = Array.from({ length: 53 }, (_, i) => row(i + 1));
  const current = data([...stocks].reverse().concat(tokens, row(91, "fusion")));
  current.clankerRanking = [address(53), address(52), address(84), address(53), ...tokens.slice(0, 51).reverse().map(r => r.identity.address)];
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
  const trending = assetDestinationQuery(scope, "trending");
  const snapshot = await first(service, trending);
  assert.deepEqual(snapshot.total, some(57));
  assert.deepEqual(snapshot.capabilities.supportedSorts, ["provider-trending"]);
  if (snapshot.nextCursor.kind !== "some") assert.fail();
  const continuation = await load(service, { version: 2, kind: "continue", query: trending, snapshotId: snapshot.snapshotId,
    cursor: snapshot.nextCursor.value, count: 1 });
  if (continuation.kind !== "continue") assert.fail();
  const result = [...snapshot.pages[0].rows, ...continuation.snapshot.pages[0].rows];
  assert.deepEqual(result.slice(0, 7).map(r => r.identity.address), [53, 82, 52, 83, 84, 81, 51].map(address));
  assert.deepEqual(result.filter(r => r.provenance.includes("clanker")).map(r => r.identity.address),
    [...new Set(current.clankerRanking)]);
  assert.equal(new Set(result.map(r => r.identity.address)).size, 57);

  const search = async (text: string) => (await first(service, { ...trending, filters: { ...trending.filters, search: text } })).pages[0].rows;
  assert.deepEqual(await search("  nVdA  "), [stocks[1], stocks[2]]);
  assert.deepEqual(await search("cStocks"), [stocks[3], stocks[1], stocks[2], stocks[0]]);
  assert.deepEqual(await search(address(81)), [stocks[0]]);
  const stocksQuery = assetDestinationQuery(scope, "stocks");
  assert.deepEqual((await first(service, { ...stocksQuery, sort: "interleaved-discovery" })).pages[0].rows, [stocks[3], stocks[1], stocks[2], stocks[0]]);
  assert.deepEqual((await first(service, stocksQuery)).pages[0].rows, stocks);

  current.rows.reverse();
  assert.equal((await check(service, snapshot, [address(81)])).status, "unchanged");
  current.rows.push(row(85, "stocks"));
  current.dataRevision = "more-stocks";
  assert.equal((await check(service, snapshot, [address(81)])).status, "replacement");
});

test("stocks that can't be bought follow everything else, by symbol, in every list and order", async () => {
  const symbols = ["ZZZc", "BBBc", "YYYc", "AAAc"];
  const stocks = symbols.map((symbol, i) => {
    const stock = row(80 + i, "stocks");
    stock.metadata.symbol = symbol;
    if (i > 1) stock.capabilities = { status: "unavailable", deploymentId: "base", reason: "route-unavailable" };
    return stock;
  });
  const tokens = [row(1), row(2), row(3), row(4)];
  const service = createAssetLoadServiceV2(async () => ok(data([...stocks].reverse().concat(tokens, row(91, "fusion")))), { logger: silentLogger });
  const listed = async (query: AssetLoadQuery) => (await first(service, query)).pages[0].rows.map(r => r.metadata.symbol);
  const stocksQuery = assetDestinationQuery(scope, "stocks"), mixed = assetDestinationQuery(scope, "all");
  for (const sort of ["name", "newest", "interleaved-discovery"] as const) {
    const open = sort === "interleaved-discovery" ? ["BBBc", "ZZZc"] : ["ZZZc", "BBBc"]; // The names are equal, so other orders fall back to the address.
    assert.deepEqual(await listed({ ...stocksQuery, sort }), [...open, "AAAc", "YYYc"]);
    assert.deepEqual((await listed({ ...mixed, sort })).slice(-2), ["AAAc", "YYYc"]);
  }
  assert.deepEqual(await listed(assetDestinationQuery(scope, "trending")), ["C", "BBBc", "C", "ZZZc", "C", "C", "AAAc", "YYYc"]);
});

test("v2 Trending preserves available results and reports incomplete coverage when either source fails", async () => {
  const trending = assetDestinationQuery(scope, "trending");
  for (const survivor of ["stocks", "clanker"] as const) {
    const available = row(1, survivor);
    const current = data([available]);
    const unavailable = survivor === "stocks" ? "clanker" : "stocks";
    current.sources = [health(survivor), { ...health(unavailable), status: "unavailable", reason: some("upstream-failure"), enumeration: "unknown" }];
    if (survivor === "stocks") delete current.clankerRanking;
    const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
    const snapshot = await first(service, trending);
    assert.deepEqual(snapshot.pages[0].rows, [available]);
    assert.deepEqual(snapshot.total, none());
    assert.equal(snapshot.sources.find(s => s.source === unavailable)?.status, "unavailable");
    current.sources[0].status = "unavailable";
    assert.equal((await service({ version: 2, kind: "query", query: trending })).status, 503);
  }
});

test("v2 hydrates delayed sources once, preserving healthy destinations and scope during failures", async () => {
  const slow = Promise.withResolvers<Awaited<ReturnType<CollectionRead>>>();
  const calls: string[] = [];
  let time = 100;
  const service = createAssetLoadServiceV2(async ({ sources }) => {
    calls.push(String(sources));
    if (sources?.includes("clanker")) return slow.promise;
    if (sources?.includes("stocks")) return err({ code: "ASSETS_UNAVAILABLE", sources: [{ ...health("stocks"), status: "unavailable" }] });
    return ok(data([row(1, "fusion"), row(2)]));
  }, { logger: silentLogger, now: () => time, budgets: { readinessMs: 5, deadlineMs: 2_000 } });
  const initial = await load(service, bootstrap);
  if (initial.kind !== "bootstrap" || initial.hydration.kind !== "some") assert.fail();
  assert.equal(initial.destinations.discover.status, "ready");
  assert.equal(initial.destinations.all.status, "pending");
  assert.equal(initial.destinations.stocks.status, "failed");
  assert.equal(calls.filter(c => c === "clanker").length, 1);
  assert.equal(calls.filter(c => c === "fusion").length, 1);
  const request = { version: 2, kind: "hydrate", scope, token: initial.hydration.value.token } as const;
  assert.equal((await service({ ...request, scope: { ...scope, deploymentId: "other" } })).status, 409);
  slow.resolve(ok(data([row(1, "fusion"), row(2)], "resolved")));
  await new Promise<void>(resolve => setImmediate(resolve));
  const completed = await load(service, request);
  if (completed.kind !== "hydrate") assert.fail();
  assert.equal(completed.destinations.clanker.status, "ready");
  assert.deepEqual(completed.hydration, none());
  assert.deepEqual(completed.destinations.discover, initial.destinations.discover);
  time += SNAPSHOT_TTL_MS;
  assert.equal((await service(request)).status, 409);
});

test("v2 stale cursors recover by neighbor at the correct batch after expiry or restart", async () => {
  let time = 100;
  const rows = Array.from({ length: 1001 }, (_, i) => row(i));
  const read: CollectionRead = async () => ok(data(rows));
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, now: () => time });
  const initial = await first(service, query);
  if (initial.nextCursor.kind !== "some") assert.fail();
  const request = { version: 2, kind: "continue", query, snapshotId: initial.snapshotId, cursor: initial.nextCursor.value, count: 3 } as const;
  const result = await load(service, request);
  if (result.kind !== "continue") assert.fail();
  assert.deepEqual(result.snapshot.pages.map(p => p.index), [1, 2, 3]);
  assert.deepEqual(result.snapshot.previousCursor, some(initial.pages[0].cursor));
  assert.equal((await service({ ...request, count: 4 })).status, 400);
  assert.equal((await service({ ...request, query: { ...query, sort: "name" } })).status, 409);
  const restarted = createAssetLoadServiceV2(read, fixedClock);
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

test("v2 Discover can opt into ten scoped ticker rows on anchored refresh and a single bounded watch", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i + 1, "fusion"));
  const service = createAssetLoadServiceV2(async () => ok(data(rows)), fixedClock);
  const discover = assetDestinationQuery(scope, "discover");
  const request = { version: 2, kind: "refresh", query: discover, anchors: [address(75)] } as const;
  const legacy = await service(request);
  if (legacy.status !== 200 || legacy.body.kind !== "refresh") assert.fail();
  assert.equal(legacy.body.tickerRefs, undefined);
  assert.equal(Object.keys(legacy.body.dictionary).length, 50);
  const result = await service({ ...request, includeTicker: true });
  if (result.status !== 200 || result.body.kind !== "refresh" || !result.body.tickerRefs) assert.fail();
  const { tickerRefs, snapshot, dictionary } = result.body;
  assert.equal(Object.keys(dictionary).length, 60);
  assert.deepEqual(tickerRefs.map(ref => dictionary[ref]), rows.slice(0, 10));
  for (const ref of [tickerRefs[1], snapshot.pages[0].refs[0], "[missing]"]) {
    assert.equal(decodeAssetLoadResponseV2({ ...result.body, tickerRefs: [ref, ...tickerRefs.slice(1)] }).kind, "error");
  }
  assert.equal(decodeAssetLoadResponseV2({ ...result.body, tickerRefs: tickerRefs.slice(1) }).kind, "error");
  const addresses = rows.map(r => r.identity.address);
  const ticker = { dataRevision: snapshot.dataRevision, addresses: addresses.slice(0, 10) };
  const watch = { version: 2, kind: "check", query: discover, snapshotId: snapshot.snapshotId, dataRevision: snapshot.dataRevision,
    orderRevision: snapshot.orderRevision, addresses: addresses.slice(50), ticker } as const;
  for (const item of rows) item.holders = { status: "unavailable", reason: "not-reported" };
  const changes = await load(service, watch);
  if (changes.kind !== "check") assert.fail();
  assert.equal(changes.rows.length, 60);
  const beat = await load(service, { ...watch, dataRevision: changes.dataRevision, ticker: { ...ticker, dataRevision: changes.dataRevision } });
  if (beat.kind !== "check") assert.fail();
  assert.deepEqual(beat.rows, []);
  assert.equal((await service({ ...watch, query })).status, 400);
  assert.equal((await service({ ...watch, addresses: addresses.slice(49) })).status, 400);
  assert.equal((await service({ ...watch, addresses: [address(1)] })).status, 400);
  assert.equal((await service({ ...watch, ticker: { ...ticker, addresses: addresses.slice(0, 11) } })).status, 400);
  assert.equal((await service({ ...watch, ticker: { ...ticker, addresses: addresses.slice(1, 11) } })).status, 409);
});

test("v2 keeps a 50-row heartbeat small, publishes fresh health and sends only freshness transitions", async () => {
  let time = 1_000;
  const execution = { kind: "source-chain" } as const;
  const rows = Array.from({ length: 50 }, (_, index) => row(index, "fusion"));
  const observed = rows[2];
  const price = (fetchedAtMs: number): AssetRow["valuation"]["primary"] => ({
    status: "available", value: { amount: "1", currency: "USD", basis: "market-price", valuationMethod: "spot" },
    context: { source: "fusion", fetchedAtMs, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } },
  });
  observed.valuation.primary = price(time);
  const read = createAssetCollection([{ ...scope, chainId: 8453, execution, fusionFreshnessMs: 15_000,
    fusion: async () => ok({ rows, execution, enumeration: "complete", fetchedAtMs: time }) }],
    async () => ok({ rows: [], next: none(), fetchedAtMs: time }), { logger: silentLogger, now: () => time });
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, now: () => time });
  const discover = assetDestinationQuery(scope, "discover");
  const initial = await first(service, discover);
  const addresses = rows.map(r => r.identity.address);
  time += 10_000;
  const beat = await check(service, initial, addresses);
  assert.equal(beat.status, "unchanged");
  assert.deepEqual(beat.rows, []);
  assert.equal(beat.dataRevision, initial.dataRevision);
  assert.deepEqual(beat.sources[0].fetchedAtMs, some(time));
  assert.ok(Buffer.byteLength(JSON.stringify(beat)) < 2_000);
  const second = await first(service, discover);
  assert.equal(second.snapshotId, initial.snapshotId);
  assert.equal(second.dataRevision, initial.dataRevision);
  assert.deepEqual(second.sources, beat.sources);

  time += 10_000;
  const stale = await check(service, initial, addresses, beat.dataRevision);
  assert.equal(stale.status, "metrics");
  assert.deepEqual(stale.rows.map(r => r.identity.address), [address(2)]);
  assert.equal(stale.rows[0].valuation.primary.status, "stale");
  time += 10_000;
  const repeat = await check(service, initial, addresses, stale.dataRevision);
  assert.equal(repeat.status, "unchanged");
  assert.deepEqual(repeat.rows, []);
  time += 10_000;
  observed.valuation.primary = price(time);
  const recovered = await check(service, initial, addresses, repeat.dataRevision);
  assert.equal(recovered.status, "metrics");
  assert.deepEqual(recovered.rows, [observed]);
  time += 10_000;
  observed.valuation.primary = price(time);
  const refetched = await check(service, initial, addresses, recovered.dataRevision);
  assert.equal(refetched.status, "unchanged");
  assert.deepEqual(refetched.rows, []);
  assert.deepEqual(refetched.sources[0].fetchedAtMs, some(time));
});

function clankerInput(i: number) {
  return { chain_id: 8453, factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4", contract_address: address(i), name: "Demo", symbol: "DEMO",
    related: { market: { priceUsd: 1, marketCap: 100, volume24h: 50, priceChangePercent24h: 5 } } };
}

test("v2 ignores rolling Clanker fetch windows and delivers only the corrected row with its current intervals", async t => {
  let time = 1_750_000_000_000;
  const now = () => time, execution = { kind: "source-chain" } as const;
  const rows = Array.from({ length: 50 }, (_, i) => clankerInput(i + 1));
  const read = createAssetCollection([{ ...scope, chainId: 8453, execution,
    fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: time }) }], async source => {
    assert.equal(source, "clanker");
    const candidates = rows.map(input => {
      const result = decodeCandidate(source, input, time);
      if (result.kind === "error") assert.fail(JSON.stringify(result.error));
      return result.value;
    });
    return ok({ rows: candidates, next: none(), fetchedAtMs: time });
  }, { logger: silentLogger, now });
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, now });
  const initial = await first(service, assetDestinationQuery(scope, "clanker"));
  const addresses = initial.pages[0].rows.map(r => r.identity.address);
  assert.equal(addresses.length, 50);
  assert.deepEqual((await check(service, initial, addresses)).rows, []);
  time += 31_000;
  const beat = await check(service, initial, addresses);
  const bytes = Buffer.byteLength(JSON.stringify(beat));
  t.diagnostic(`Clanker heartbeat: ${beat.rows.length} rows, ${bytes} bytes`);
  assert.equal(beat.status, "unchanged");
  assert.deepEqual(beat.rows, []);
  assert.equal(beat.dataRevision, initial.dataRevision);
  assert.deepEqual(beat.sources[0].fetchedAtMs, some(time));
  assert.ok(bytes < 2_000);

  time += 31_000;
  rows[2].related.market.volume24h = 51;
  const corrected = await check(service, initial, addresses, beat.dataRevision);
  t.diagnostic(`Clanker correction: ${corrected.rows.length} rows, ${Buffer.byteLength(JSON.stringify(corrected))} bytes`);
  assert.equal(corrected.status, "metrics");
  assert.deepEqual(corrected.rows.map(r => r.identity.address), [address(3)]);
  const { volume24h, returns } = corrected.rows[0], change = returns["24h"];
  if (volume24h.status !== "available" || change.status !== "available") assert.fail();
  assert.equal(volume24h.value.amount, "51");
  const interval = { startMs: time - 86_400_000, endMs: time, coverage: "unknown" };
  assert.deepEqual(volume24h.value.interval, interval);
  assert.deepEqual(change.value.interval, some(interval));
  time += 31_000;
  assert.deepEqual((await check(service, initial, addresses, corrected.dataRevision)).rows, []);
});

test("v2 preserves partial starts, coverage and measured interval corrections in a watch", async () => {
  const time = 1_750_000_000_000;
  const input = { ...clankerInput(1), deployed_at: new Date(time - 60_000).toISOString() };
  const at = (fetchedAtMs: number) => {
    const result = decodeCandidate("clanker", input, fetchedAtMs);
    if (result.kind === "error") assert.fail();
    return normalizeCatalog(result.value.row, "base", { kind: "source-chain" });
  };
  const current = data([at(time)]);
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
  const initial = await first(service, assetDestinationQuery(scope, "clanker"));
  current.rows[0] = at(time + 31_000);
  assert.deepEqual((await check(service, initial, [address(1)])).rows, []);
  let revision = initial.dataRevision;
  const expectCorrection = async () => {
    const result = await check(service, initial, [address(1)], revision);
    assert.deepEqual(result.rows, current.rows);
    revision = result.dataRevision;
  };
  const { volume24h, returns } = current.rows[0], change = returns["24h"];
  if (volume24h.status !== "available" || change.status !== "available" || change.value.interval.kind !== "some") assert.fail();
  assert.equal(volume24h.value.interval.coverage, "partial");
  volume24h.value.interval.startMs++;
  await expectCorrection();
  volume24h.value.interval.coverage = "unknown";
  await expectCorrection();
  change.context.measuredAtMs = some(time);
  await expectCorrection();
  change.context.fetchedAtMs++;
  change.value.interval.value.endMs++;
  await expectCorrection();
});

test("v2 compares each tab and newly visible page against its own acknowledged rows, including reversions", async () => {
  const current = data(Array.from({ length: 52 }, (_, index) => row(index)));
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
  const a = await first(service, query), b = await first(service, query);
  assert.equal(a.snapshotId, b.snapshotId);
  const visible = a.pages[0].rows.map(r => r.identity.address);
  const update = (index: number, count: string) => {
    current.dataRevision = index + "-" + count;
    current.rows[index].holders = { status: "available", value: { count, methodology: "positive-balance-addresses" },
      context: { source: "clanker", fetchedAtMs: 20, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } } };
  };
  update(51, "1");
  const offscreen = await check(service, a, visible);
  assert.equal(offscreen.status, "unchanged");
  assert.deepEqual(offscreen.rows, []);
  update(2, "1");
  const firstUpdate = await check(service, a, visible, offscreen.dataRevision);
  assert.deepEqual(firstUpdate.rows, [current.rows[2]]);
  update(3, "5");
  const missed = await check(service, b, visible);
  assert.deepEqual(missed.rows, [current.rows[2], current.rows[3]]);
  const caughtUp = await check(service, a, visible, firstUpdate.dataRevision);
  assert.deepEqual(caughtUp.rows, [current.rows[3]]);
  assert.equal(caughtUp.dataRevision, missed.dataRevision);
  const nextPage = await check(service, a, [address(50), address(51)]);
  assert.deepEqual(nextPage.rows, [current.rows[51]]);
  current.rows[2] = row(2);
  current.dataRevision = "reverted";
  const back = await check(service, a, visible, caughtUp.dataRevision);
  assert.deepEqual(back.rows, [row(2)]);
  assert.deepEqual((await check(service, b, visible, missed.dataRevision)).rows, [row(2)]);
  assert.deepEqual((await check(service, a, visible, back.dataRevision)).rows, []);
});

test("v2 evicts old watch history without invalidating the newest acknowledgement or immutable base", async () => {
  const current = data([row(1)]);
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
  const initial = await first(service, query);
  let revision = initial.dataRevision, oldest = revision;
  for (let i = 1; i <= 70; i++) {
    current.dataRevision = String(i);
    current.rows[0].metadata.name = "Changed " + i;
    const changed = await check(service, initial, [address(1)], revision);
    assert.deepEqual(changed.rows, current.rows);
    revision = changed.dataRevision;
    if (i === 1) oldest = revision;
  }
  assert.deepEqual((await check(service, initial, [address(1)], revision)).rows, []);
  assert.deepEqual((await check(service, initial, [address(1)])).rows, current.rows);
  assert.equal((await service({ version: 2, kind: "check", query, snapshotId: initial.snapshotId,
    orderRevision: initial.orderRevision, dataRevision: oldest, addresses: [address(1)] })).status, 409);
});

test("v2 bounded watch updates survive missed revisions and preserve ordered snapshot observations", async () => {
  const current = data([row(1), row(2), row(3)]);
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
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
  assert.deepEqual(replacement.rows, []);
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
  const read: CollectionRead = async ({ addresses }) => {
    assert.deepEqual(addresses, [address(3), address(1), address(4)]);
    return ok({ ...records, launchHints: hints });
  };
  const handler = createAssetLoadHandler({ mode: "load", v1: createAssetLoadService(read), v2: createAssetLoadServiceV2(read, fixedClock) });
  const proxy = createAssetLoadProxy(async (url, init) => handler(new Request(url, init)), "/api/v1/load", localSettings);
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
  const service = createAssetLoadServiceV2(async () => wait.promise, { logger: silentLogger, now: () => time, budgets: { readinessMs: 5, deadlineMs: 100 } });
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

test("v2 answers a collection that rejects as unavailable, logs its cause and reads it again next time", async () => {
  const { logger, lines } = recordedLog();
  let broken = true;
  const service = createAssetLoadServiceV2(async () => {
    if (broken) throw new Error("collection defect");
    return ok(data([row(1)]));
  }, { ...fixedClock, logger });
  const failed = await service({ version: 2, kind: "query", query });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "ASSETS_UNAVAILABLE");
  assert.deepEqual(failed.body.sources.map(({ source, status }) => ({ source, status })), [{ source: "clanker", status: "unavailable" }]);
  assert.deepEqual(lines.map(({ level, event, error }) => ({ level, event, message: (error as Error).message })),
    [{ level: "error", event: "catalog.collection.failed", message: "collection defect" }]);
  broken = false;
  assert.equal((await first(service, query)).pages.length, 1);
  assert.equal(lines.length, 1);
});

test("v2 binds empty snapshots and revision checks to their execution context", async () => {
  const current = data([]);
  current.execution = { kind: "fork", chainId: 31337, sourceChainId: 8453,
    instanceId: "original", forkBlock: { number: "1", hash: "0x" + "1".repeat(64) } };
  const service = createAssetLoadServiceV2(async () => ok(current), fixedClock);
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
  const read: CollectionRead = async ({ scope: requested }) => requested.deploymentId === scope.deploymentId && requested.chainId === scope.chainId
    ? ok(data(Array.from({ length: 251 }, (_, i) => row(i)))) : err({ code: "UNSUPPORTED_DEPLOYMENT" });
  const current = createAssetLoadServiceV2(read, { logger: silentLogger, now: () => time });
  const handler = createAssetLoadHandler({ mode: "load", v1: createAssetLoadService(read, () => time), v2: current });
  const trending = createAssetLoadHandler({ mode: "trending", v1: createAssetLoadService(read, () => time) });
  const server = createCatalogServer(backendSettings(), basePin, silentLogger, { load: handler, trending });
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
    }, "/api/v1/load", localSettings);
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
    const mismatchedProxy = createAssetLoadProxy(async () => Response.json(await (await send({ version: 2, kind: "query", query })).json()), "/api/v1/load", localSettings);
    assert.equal((await mismatchedProxy(new Request(`${origin}/api/v1/load`, { method: "POST", body: JSON.stringify(bootstrap) }))).status, 503);
    time += SNAPSHOT_TTL_MS;
    assert.equal((await send(continuation)).status, 409);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("a destination completing during eligibility checks retains a usable hydration token", async () => {
  const delayed = Promise.withResolvers<Awaited<ReturnType<CollectionRead>>>();
  const service = createAssetLoadServiceV2(async ({ sources, registry }) => {
    if (sources?.includes("clanker")) return delayed.promise;
    if (!registry?.requireHead) {
      delayed.resolve(ok(data([row(2)])));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return ok({ ...data([row(1, "fusion")]), eligibilityRevision: "verified" });
  }, { ...fixedClock, budgets: { readinessMs: 10, deadlineMs: 2_000 } });
  const initial = await load(service, bootstrap);
  if (initial.kind !== "bootstrap" || initial.hydration.kind !== "some") assert.fail();
  assert.equal(initial.destinations.clanker.status, "pending");
  const completed = await load(service, { version: 2, kind: "hydrate", scope, token: initial.hydration.value.token });
  if (completed.kind !== "hydrate") assert.fail();
  assert.equal(completed.destinations.clanker.status, "ready");
  assert.deepEqual(completed.hydration, none());
});

test("v2 totals cover every portfolio, count nested value once and never report unknown as zero", async () => {
  const block = { number: "25", hash: "0x" + "1".repeat(64) };
  const context = { source: "fusion" as const, fetchedAtMs: 10, measuredAtMs: some(10), block: some(block), derivation: { kind: "reported" as const } };
  const backed = (i: number, amount: string, children: string[] = []): AssetRow => {
    const base = row(i, "fusion");
    if (base.extension.kind !== "fusion") assert.fail();
    base.metadata.symbol = "P" + i;
    base.extension.backing = { status: "available", context, value: { amount, currency: "USDC", coverage: "complete",
      valuedConstituents: 1, totalConstituents: 1, block, valuationMethod: "test" } };
    if (children.length) base.extension.basket = { block, supply: some("1"), composition: "nested", executionLegs: children.length, exposure: [], parents: [],
      holdings: children.map((value, n) => ({ address: address(n + 1), kind: "child" as const, quantity: some("1"), valueUsdc: some(value), currentPercent: none(), targetBps: none() })) };
    return base;
  };
  const totals = async (rows: AssetRow[], enumeration: AssetSourceHealth["enumeration"] = "complete") => {
    const all = data(rows);
    const service = createAssetLoadServiceV2(async () => ok({ ...all, sources: all.sources.map(source => ({ ...source, enumeration })) }), fixedClock);
    const body = await load(service, { version: 2, kind: "totals", scope });
    if (body.kind !== "totals") assert.fail();
    return body.totals;
  };
  // 160 portfolios span more pages than a first load delivers.
  const many = await totals([...Array.from({ length: 159 }, (_, i) => backed(i + 1, "0.1")), backed(500, "100.25", ["0.1", "0.05"])]);
  assert.deepEqual(many.backing, some({ amount: "116", complete: true, stale: false }));
  assert.equal(many.top.length, 7);
  assert.equal(many.more, 153);
  assert.deepEqual(many.top[0], { address: address(500), symbol: "P500", backing: "100.1" });
  assert.deepEqual(many.volume24h, none());

  const partial = await totals([backed(1, "2.5"), row(2, "fusion")]);
  assert.deepEqual(partial.backing, some({ amount: "2.5", complete: false, stale: false }));
  assert.deepEqual((await totals([backed(1, "2.5")], "partial")).backing, some({ amount: "2.5", complete: false, stale: false }));
  assert.deepEqual((await totals([row(1, "fusion")])).backing, none());
  assert.deepEqual((await totals([])).backing, some({ amount: "0", complete: true, stale: false }));

  const traded = backed(1, "1"), nested = backed(2, "1");
  for (const [target, directUsdc, nestedUsdc] of [[traded, "100", "0"], [nested, "5", "40"]] as const) {
    if (target.extension.kind !== "fusion") assert.fail();
    target.extension.history = { return7d: missing, sinceLaunch: missing, points: [], volume24h: some({ directUsdc, nestedUsdc, internalUsdc: "0" }) };
  }
  assert.deepEqual((await totals([traded, nested])).volume24h, some({ amount: "105", complete: true }));
});
