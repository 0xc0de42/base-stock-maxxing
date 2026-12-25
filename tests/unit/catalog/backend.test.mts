import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCatalogResponse, err, none, ok, some, type CatalogSource, type SourceWarning } from "../../../packages/catalog-contracts/src/index.ts";
import { populatedRow } from "../../../packages/catalog-contracts/src/fixtures.ts";
import { createCatalogHandler, createCatalogService } from "../../../backend/src/catalog/service.ts";
import { readCStocks } from "../../../backend/src/catalog/cstocks.ts";
import { createProviderReader, decodeCandidate, type Candidate, type ProviderRead } from "../../../backend/src/catalog/providers.ts";
import { backendSettings } from "../../helpers/backend-settings.mts";
import { createLogger } from "../../../backend/src/config/logger.ts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
const warning = (source: CatalogSource): SourceWarning => ({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() });
const candidate = (id: number, source: CatalogSource = "clanker"): Candidate => ({ row: { ...populatedRow,
  identity: { chainId: 8453, address: `0x${id.toString(16).padStart(40, "0")}` }, execution: { kind: "source-chain" },
  price: populatedRow.price.status === "available" || populatedRow.price.status === "stale"
    ? { ...populatedRow.price, context: { ...populatedRow.price.context, source } } : populatedRow.price,
  volume: populatedRow.volume.status === "available" || populatedRow.volume.status === "stale"
    ? { ...populatedRow.volume, context: { ...populatedRow.volume.context, source } } : populatedRow.volume,
  name: `Token ${id}`, symbol: "SAME", supply: { status: "unavailable", reason: "not-reported" }, provenance: [source] }, launchedAtMs: some(1_800_000_000_000 - id) });
async function request(handler: ReturnType<typeof createCatalogHandler>, query = "") {
  const response = await handler(new Request(`http://localhost/api/v1/assets${query ? `?${query}` : ""}`));
  const body: unknown = await response.json();
  const decoded = decodeCatalogResponse({ status: response.status, body });
  assert.equal(decoded.kind, "ok", JSON.stringify(body));
  return decoded.value;
}
test("handler and shared decoder distinguish empty, partial empty, cached outage and uncached outage", async () => {
  for (const sources of [["clanker"], ["clanker", "stocks"]] as CatalogSource[][]) {
    let time = 1_800_000_000_000; let failing: CatalogSource[] = [];
    const read: ProviderRead = async source => failing.includes(source) ? err(warning(source)) : ok({ rows: [], next: none(), fetchedAtMs: time });
    const handler = createCatalogHandler(createCatalogService(read, () => time));
    const params = `sources=${sources.join(",")}`;
    const empty = await request(handler, params); assert.equal(empty.status, 200);
    if (empty.status === 200) { assert.equal(empty.body.page.coverage, "complete"); assert.deepEqual(empty.body.page.rows, []); }
    time += 11_000; failing = sources;
    const cached = await request(handler, params); assert.equal(cached.status, 200);
    if (cached.status === 200 && empty.status === 200) {
      assert.equal(cached.body.page.freshness.status, "cached"); assert.deepEqual(cached.body.page.sources, empty.body.page.sources);
    }
    const unavailable = await request(handler, `${params}&q=uncached`); assert.equal(unavailable.status, 503);
    time += 300_001; assert.equal((await request(handler, params)).status, 503);
    if (sources.length > 1) {
      failing = ["stocks"];
      const partial = await request(handler, `${params}&q=partial`); assert.equal(partial.status, 200);
      if (partial.status === 200) { assert.equal(partial.body.page.coverage, "partial"); assert.deepEqual(partial.body.page.rows, []); }
    }
  }
});
test("pagination retains overflow, merges identities rather than symbols, and binds immutable cursors", async () => {
  let time = 1_800_000_000_000;
  const read: ProviderRead = async (source, _query, cursor) => ok({ rows: cursor.kind === "some" ? [candidate(5, source)] :
    source === "clanker" ? [candidate(1), candidate(2), candidate(3)] : [candidate(1, "stocks"), candidate(4, "stocks")],
    next: cursor.kind === "some" || source === "stocks" ? none() : some("provider-page-2"), fetchedAtMs: time });
  const handler = createCatalogHandler(createCatalogService(read, () => time));
  let query = "sources=clanker,stocks&limit=1"; const ids: string[] = []; let firstCursor = "";
  for (let page = 0; page < 8; page++) {
    const response = await request(handler, query); assert.equal(response.status, 200);
    if (response.status !== 200) break;
    ids.push(...response.body.page.rows.map(row => row.identity.address));
    if (page === 0) assert.deepEqual(response.body.page.rows[0]?.provenance, ["stocks", "clanker"]);
    const next = response.body.page.nextCursor; if (next.kind === "none") break;
    if (!firstCursor) firstCursor = next.value;
    query = `sources=clanker,stocks&limit=1&cursor=${next.value}`;
  }
  assert.equal(ids.length, 5); assert.equal(new Set(ids).size, 5);
  assert.equal(ids[1], candidate(4).row.identity.address, "one-row discovery pages rotate sources");
  for (const changed of ["q=changed", "sort=newest", "limit=2", "sources=clanker"]) {
    const params = new URLSearchParams(`sources=clanker,stocks&limit=1&cursor=${firstCursor}`);
    const change = new URLSearchParams(changed); change.forEach((value, key) => params.set(key, value));
    assert.equal((await request(handler, params.toString())).status, 409);
  }
  time += 300_001; assert.equal((await request(handler, `sources=clanker,stocks&limit=1&cursor=${firstCursor}`)).status, 409);
});
test("query validation and concurrent request coalescing", async () => {
  let calls = 0;
  const read: ProviderRead = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 10)); return ok({ rows: [], next: none(), fetchedAtMs: Date.now() }); };
  const handler = createCatalogHandler(createCatalogService(read));
  await Promise.all(Array.from({ length: 5 }, () => request(handler, "sources=clanker"))); assert.equal(calls, 1);
  for (const bad of ["limit=0", "sources=clanker,clanker", "sources=nope", "cursor=", "q=a&q=b", "unexpected=1", "sort=provider-ranking", `q=${"x".repeat(201)}`]) {
    assert.equal((await request(handler, bad)).status, 400);
  }
});
test("filtering cannot leak unrelated rows and newest orders available candidates", async () => {
  const read: ProviderRead = async () => ok({ rows: [candidate(3), candidate(1), candidate(2)], next: none(), fetchedAtMs: Date.now() });
  const handler = createCatalogHandler(createCatalogService(read));
  const response = await request(handler, "sources=clanker&q=Token%202&sort=newest");
  assert.equal(response.status, 200); if (response.status === 200) assert.deepEqual(response.body.page.rows.map(row => row.name), ["Token 2"]);
  const newest = await request(handler, "sources=clanker&sort=newest");
  if (newest.status === 200) assert.deepEqual(newest.body.page.rows.map(row => row.name), ["Token 1", "Token 2", "Token 3"]);
});
const launch = { chain_id: 8453, factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4",
  contract_address: "0x1111111111111111111111111111111111111111", symbol: "ZERO", name: "Zero", deployed_at: "2026-01-01T00:00:00Z",
  related: { market: { priceUsd: 0, marketCap: 0, volume24h: 0 } } };
test("adapter preserves legitimate zero, unpriced observations, measurement absence and short window coverage", () => {
  const fetched = Date.parse("2026-01-01T01:00:00Z");
  const zero = decodeCandidate("clanker", launch, fetched); assert.equal(zero.kind, "ok");
  if (zero.kind === "ok") {
    assert.equal(zero.value.row.price.status, "available");
    const volume = zero.value.row.volume; assert.equal(volume.status, "available");
    if (volume.status === "available") { assert.equal(volume.value.amount, 0); assert.equal(volume.value.interval.coverage, "partial"); assert.deepEqual(volume.context.measuredAtMs, none()); assert.equal(volume.context.fetchedAtMs, fetched); }
  }
  const unpriced = decodeCandidate("clanker", { ...launch, related: { market: { priceUsd: null, marketCap: null, volume24h: null } } }, fetched);
  assert.equal(unpriced.kind, "ok"); if (unpriced.kind === "ok") assert.equal(unpriced.value.row.volume.status, "unavailable");
  const historicalVolume = decodeCandidate("clanker", { ...launch, related: { market: { priceUsd: null, marketCap: null, volume24h: 25 } } }, fetched);
  assert.equal(historicalVolume.kind, "ok");
  if (historicalVolume.kind === "ok") {
    assert.equal(historicalVolume.value.row.price.status, "unavailable");
    const volume = historicalVolume.value.row.volume;
    assert.equal(volume.status, "available");
    if (volume.status === "available") assert.equal(volume.value.amount, 25);
  }
  assert.equal(decodeCandidate("clanker", { ...launch, chain_id: 1 }, fetched).kind, "error");
});
test("provider transport honors cached original fetch time, validates payloads and surfaces retry time", async () => {
  let time = 1_800_000_000_000; let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return Response.json({ data: [launch], cursor: null }, { headers: { "cache-control": "max-age=30" } }); };
  const { logger, lines } = recordedLog();
  const read = createProviderReader(backendSettings(), logger, fetcher, () => time);
  const query = { search: "", sources: ["clanker"] as CatalogSource[], sort: "newest" as const, pageSize: 20, cursor: none<string>() };
  const first = await read("clanker", query, none()); time += 1000;
  const cached = await read("clanker", query, none()); assert.equal(calls, 1); assert.deepEqual(cached, first);
  const event = { level: "debug", event: "catalog.provider.http", source: "clanker", outcome: "ok", coalesced: false, latencyMs: 0 };
  assert.deepEqual(lines, [{ ...event, cacheHit: false, ageMs: 0 }, { ...event, cacheHit: true, ageMs: 1000 }]);
  const limited = createProviderReader(backendSettings(), silentLogger, async () => new Response(null, { status: 429, headers: { "retry-after": "3" } }), () => time);
  assert.deepEqual(await limited("clanker", query, none()), err({ source: "clanker", code: "SOURCE_RATE_LIMITED", retryAtMs: some(time + 3000) }));
  const malformed = createProviderReader(backendSettings(), silentLogger, async () => Response.json({ data: [null], cursor: null }));
  const invalid = await malformed("clanker", query, none()); assert.equal(invalid.kind, "error"); if (invalid.kind === "error") assert.equal(invalid.error.code, "SOURCE_INVALID_DATA");
  const truncated = createProviderReader(backendSettings(), silentLogger, async () => Response.json({ data: [launch], partial: true }));
  const partialPage = await truncated("clanker", query, none());
  assert.equal(partialPage.kind, "error");
  if (partialPage.kind === "error") assert.equal(partialPage.error.code, "SOURCE_INVALID_DATA");
});
test("simultaneous provider reads share one request, and a failed one is requested again", async () => {
  let calls = 0;
  const { logger, lines } = recordedLog();
  const fetcher: typeof fetch = async () => { calls++; return new Response(null, { status: 500 }); };
  const read = createProviderReader(backendSettings(), logger, fetcher, () => 1_800_000_000_000);
  const query = { search: "", sources: ["clanker"] as CatalogSource[], sort: "newest" as const, pageSize: 20, cursor: none<string>() };
  const [first, second] = await Promise.all([read("clanker", query, none()), read("clanker", query, none())]);
  assert.equal(calls, 1); assert.deepEqual(first, err(warning("clanker"))); assert.deepEqual(second, first);
  assert.deepEqual(lines.map(line => line.outcome), ["coalesced", "SOURCE_UNAVAILABLE"]);
  await read("clanker", query, none()); assert.equal(calls, 2);
});
test("a provider read that can't be logged fails its own caller and doesn't hold up the next request", async () => {
  let calls = 0;
  const logger = createLogger({ level: "debug", write: () => { throw new Error("log unavailable"); } });
  const fetcher: typeof fetch = async () => { calls++; return new Response(null, { status: 500 }); };
  const read = createProviderReader(backendSettings(), logger, fetcher);
  const query = { search: "", sources: ["clanker"] as CatalogSource[], sort: "newest" as const, pageSize: 20, cursor: none<string>() };
  for (const expected of [1, 2]) {
    await assert.rejects(read("clanker", query, none()), /log unavailable/);
    assert.equal(calls, expected);
  }
});
test("Clanker and stock fixtures retain provider provenance and missing metrics", () => {
  const fetched = Date.parse("2026-01-01T12:00:00Z"), measured = "2026-01-01T11:00:00Z";
  const clanker = decodeCandidate("clanker", { chain_id: 8453, contract_address: launch.contract_address,
    factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4", name: "Clanker", symbol: "CLANK",
    related: { market: { priceUsd: 0, volume24h: 0, marketDataUpdatedAt: measured, priceChangePercent24h: -2 } } }, fetched);
  assert.equal(clanker.kind, "ok");
  if (clanker.kind === "ok") {
    const price = clanker.value.row.price; assert.equal(price.status, "stale");
    if (price.status === "stale") { assert.equal(price.value.amount, 0); assert.equal(price.context.source, "clanker"); assert.deepEqual(price.context.measuredAtMs, some(Date.parse(measured))); }
    const change = clanker.value.row.change; if (change.status === "stale") { assert.equal(change.value.amount, -2); assert.equal(change.value.interval.coverage, "unknown"); }
  }
  const stocks = readCStocks();
  assert.equal(stocks.kind, "ok");
  const stock = stocks.value.rows[0].row;
  assert.deepEqual(stock.provenance, ["stocks"]);
  assert.equal(stock.volume.status, "unavailable");
  assert.equal(stock.price.status, "unavailable");
});
test("filtered provider continuations are scanned before declaring a complete empty result", async () => {
  let calls = 0;
  const read: ProviderRead = async (_source, _query, cursor) => { calls++; return ok({ rows: [candidate(cursor.kind === "none" ? 1 : 2)], next: cursor.kind === "none" ? some("next") : none(), fetchedAtMs: Date.now() }); };
  const handler = createCatalogHandler(createCatalogService(read));
  const response = await request(handler, "sources=clanker&q=Token%202");
  assert.equal(calls, 2); if (response.status === 200) assert.deepEqual(response.body.page.rows.map(row => row.name), ["Token 2"]); else assert.fail("Expected a usable matching page");
});

test("an unavailable source cannot sustain empty pagination and refresh can recover it", async () => {
  let time = 1_800_000_000_000;
  let stocksFailed = true;
  const read: ProviderRead = async source => source === "stocks" && stocksFailed ? err(warning(source)) :
    ok({ rows: source === "clanker" ? [candidate(1), candidate(2)] : [candidate(3, "stocks")], next: none(), fetchedAtMs: time });
  const handler = createCatalogHandler(createCatalogService(read, () => time));
  const query = "sources=clanker,stocks&limit=1";
  const first = await request(handler, query);
  assert.equal(first.status, 200);
  if (first.status !== 200 || first.body.page.nextCursor.kind !== "some") return assert.fail("Expected buffered continuation");
  const last = await request(handler, `${query}&cursor=${first.body.page.nextCursor.value}`);
  assert.equal(last.status, 200);
  if (last.status !== 200) return assert.fail("Expected partial page");
  assert.equal(last.body.page.rows.length, 1);
  assert.equal(last.body.page.coverage, "partial");
  assert.deepEqual(last.body.page.nextCursor, none());
  const empty = await request(handler, `${query}&q=absent`);
  assert.equal(empty.status, 200);
  if (empty.status !== 200) return assert.fail("Expected partial empty page");
  assert.deepEqual(empty.body.page.rows, []);
  assert.deepEqual(empty.body.page.nextCursor, none());
  assert.equal(empty.body.page.coverage, "partial");
  stocksFailed = false; time += 11_000;
  const recovered = await request(handler, query);
  assert.equal(recovered.status, 200);
  if (recovered.status === 200) {
    assert.equal(recovered.body.page.coverage, "complete");
    const next = recovered.body.page.nextCursor;
    if (next.kind !== "some") return assert.fail("Expected recovered stock rows");
    const continued = await request(handler, `${query}&cursor=${next.value}`);
    assert.equal(continued.status, 200);
    if (continued.status === 200) assert.ok(continued.body.page.rows.some(row => row.provenance.includes("stocks")));
  }
});

for (const outage of [false, true]) {
  test(`refresh repairs an evicted outgoing cursor${outage ? " during cached outage fallback" : " during fresh cache reuse"}`, async () => {
    const time = 1_800_000_000_000;
    let failing = false;
    let calls = 0;
    const read: ProviderRead = async () => {
      calls++;
      return failing ? err(warning("clanker")) : ok({ rows: Array.from({ length: 100 }, (_, index) => candidate(index + 1)), next: none(), fetchedAtMs: time });
    };
    const handler = createCatalogHandler(createCatalogService(read, () => time));
    const query = "sources=clanker&limit=1";
    const original = await request(handler, query);
    if (original.status !== 200 || original.body.page.nextCursor.kind !== "some") return assert.fail("Expected original continuation");
    // Each query binds a distinct checkpoint; the response cache holds twice as many.
    for (let limit = 2; limit <= 65; limit++) await request(handler, `sources=clanker&limit=${limit}`);
    assert.equal((await request(handler, `${query}&cursor=${original.body.page.nextCursor.value}`)).status, 409);
    failing = outage;
    const before = calls;
    const refreshed = await request(handler, query);
    assert.equal(refreshed.status, 200);
    assert.equal(calls, before + 1, "dead outgoing cursor bypasses the fresh response cache");
    if (refreshed.status !== 200) return assert.fail("Expected retained data");
    assert.deepEqual(refreshed.body.page.rows, original.body.page.rows);
    assert.deepEqual(refreshed.body.page.sources, original.body.page.sources);
    if (outage) {
      assert.equal(refreshed.body.page.freshness.status, "cached");
      assert.deepEqual(refreshed.body.page.nextCursor, none());
    } else {
      const next = refreshed.body.page.nextCursor;
      if (next.kind !== "some") return assert.fail("Expected regenerated continuation");
      assert.notEqual(next.value, original.body.page.nextCursor.value);
      const continued = await request(handler, `${query}&cursor=${next.value}`);
      assert.equal(continued.status, 200);
      if (continued.status === 200) assert.equal(continued.body.page.rows[0]?.name, "Token 2");
    }
  });
}

test("a failed provider continuation terminates an empty partial page", async () => {
  const read: ProviderRead = async (source, _query, cursor) => {
    if (source === "clanker") return ok({ rows: [], next: none(), fetchedAtMs: Date.now() });
    return cursor.kind === "some" ? err(warning(source)) :
      ok({ rows: [candidate(1, source)], next: some("stocks-next"), fetchedAtMs: Date.now() });
  };
  const handler = createCatalogHandler(createCatalogService(read));
  const query = "sources=clanker,stocks&limit=1";
  const first = await request(handler, query);
  if (first.status !== 200 || first.body.page.nextCursor.kind !== "some") return assert.fail("Expected viable stock continuation");
  const failed = await request(handler, `${query}&cursor=${first.body.page.nextCursor.value}`);
  assert.equal(failed.status, 200);
  if (failed.status === 200) {
    assert.deepEqual(failed.body.page.rows, []);
    assert.equal(failed.body.page.coverage, "partial");
    assert.deepEqual(failed.body.page.nextCursor, none());
  }
});

test("mixed Clanker deployment pages retain admitted rows and the upstream continuation", async () => {
  const valid = { chain_id: 8453, contract_address: launch.contract_address,
    factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4", name: "Supported", symbol: "YES" };
  const unsupported = { ...valid, factory_address: "0x2222222222222222222222222222222222222222", type: "future_factory" };
  const query = { search: "", sources: ["clanker"] as CatalogSource[], sort: "newest" as const, pageSize: 20, cursor: none<string>() };
  const read = (rows: unknown[]) => createProviderReader(backendSettings(), silentLogger, async () => Response.json({ data: rows, cursor: "upstream-next" }), () => 1_800_000_000_000)("clanker", query, none());
  const mixed = await read([valid, unsupported]);
  assert.equal(mixed.kind, "ok");
  if (mixed.kind === "ok") {
    assert.deepEqual(mixed.value.rows.map(candidate => candidate.row.name), ["Supported"]);
    assert.deepEqual(mixed.value.next, some("upstream-next"));
  }
  const skipped = await read([unsupported]);
  assert.equal(skipped.kind, "ok");
  if (skipped.kind === "ok") { assert.deepEqual(skipped.value.rows, []); assert.deepEqual(skipped.value.next, some("upstream-next")); }
  for (const malformed of [null, { ...unsupported, contract_address: "invalid" }, { ...unsupported, factory_address: "invalid" },
    { ...unsupported, related: { market: { marketCap: -1 } } }]) {
    const failure = await read([valid, malformed]);
    assert.equal(failure.kind, "error");
    if (failure.kind === "error") assert.equal(failure.error.code, "SOURCE_INVALID_DATA");
  }
});

test("USD supply valuation survives provider, handler, client and legacy minimum-cap filtering", async () => {
  const now = Date.parse("2026-01-01T01:00:00Z");
  const { createCatalogClient } = await import("../../../frontend/src/fusion/catalog/snapshot-client.ts");
  const { catalogRowToAsset } = await import("../../../frontend/src/fusion/catalog/projection.ts");
  const { pickerRows } = await import("../../../frontend/src/fusion/catalog/selection.ts");
  const query = { search: "", sources: ["clanker"] as CatalogSource[], sort: "provider-ranking" as const, pageSize: 20, cursor: none<string>() };
  for (const value of [0, 5_000_000, null]) {
    const provider = createProviderReader(backendSettings(), silentLogger, async () => Response.json({ data: [{ ...launch, related: { market: { ...launch.related.market, marketCap: value } } }], cursor: null }), () => now);
    const handler = createCatalogHandler(createCatalogService(provider, () => now));
    const client = createCatalogClient(async (input, init) => handler(new Request(new URL(String(input), "http://localhost"), init)));
    const result = await client.read(query, new AbortController().signal);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") continue;
    const row = result.value.page.rows[0]; assert.ok(row);
    assert.equal(row.supplyValueUsd.status, value === null ? "unavailable" : "available");
    const asset = catalogRowToAsset(row);
    assert.equal(asset.catalogMetrics?.supplyValueUsd, value ?? undefined);
    assert.equal(pickerRows("clanker", [asset], [], [], "", { groups: [], minCap: 1_000_000, gainers: false, eligibleOnly: false }, now).length, value === 5_000_000 ? 1 : 0);
  }
  const malformed = decodeCandidate("clanker", { ...launch, related: { market: { marketCap: "100" } } }, now);
  assert.equal(malformed.kind, "error");
  const clanker = decodeCandidate("clanker", { chain_id: 8453, contract_address: launch.contract_address,
    factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4",
    related: { market: { marketCap: 123, marketDataUpdatedAt: "2026-01-01T00:00:00Z" } } }, now);
  assert.equal(clanker.kind, "ok");
  if (clanker.kind === "ok") {
    assert.equal(clanker.value.row.supplyValueUsd.status, "stale");
    assert.equal(catalogRowToAsset(clanker.value.row).catalogMetrics, undefined);
  }
});

test("live Clanker fields retain creator, launch and all provider windows without inventing complete history", async () => {
  const fetched = Date.parse("2026-12-10T12:00:00Z");
  const payload = { chain_id: 8453, contract_address: launch.contract_address,
    factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4", name: "Live shape", symbol: "LIVE",
    admin: launch.contract_address, msg_sender: "0x2222222222222222222222222222222222222222", deployed_at: "2026-12-10T10:00:00Z",
    related: { market: { priceUsd: 0, volume24h: 0, marketCap: 0, marketDataUpdatedAt: "2026-12-10T12:00:00Z",
      priceChangePercent1h: 0, priceChangePercent4h: -4, priceChangePercent12h: 12, priceChangePercent24h: 24 } } };
  const result = decodeCandidate("clanker", payload, fetched);
  if (result.kind !== "ok") return assert.fail("Representative live shape must decode");
  const row = result.value.row;
  assert.deepEqual(row.creator, some(launch.contract_address));
  assert.deepEqual(row.launchedAtMs, some(Date.parse(payload.deployed_at)));
  assert.deepEqual(row.reportedChanges.map(change => change.status === "available" ? change.value : null), [
    { windowHours: 1, amount: 0, unit: "percentage-points", coverage: "unknown" },
    { windowHours: 4, amount: -4, unit: "percentage-points", coverage: "partial" },
    { windowHours: 12, amount: 12, unit: "percentage-points", coverage: "partial" },
    { windowHours: 24, amount: 24, unit: "percentage-points", coverage: "partial" },
  ]);
  const { catalogRowToAsset } = await import("../../../frontend/src/fusion/catalog/projection.ts");
  const projected = catalogRowToAsset(row);
  assert.equal(projected.trending?.creator, launch.contract_address);
  assert.equal(projected.trending?.createdAt, "2026-12-10T10:00:00.000Z");
  assert.equal(projected.change, undefined, "Partial provider claims cannot become fixed-day returns");
  assert.equal(projected.trending?.changes, undefined);
  assert.deepEqual(projected.catalogRow.reportedChanges, row.reportedChanges);
  const missingTime = decodeCandidate("clanker", { ...payload, admin: null, deployed_at: null,
    related: { market: { priceChangePercent1h: 0 } } }, fetched);
  if (missingTime.kind !== "ok") return assert.fail("Missing metadata should remain absent");
  assert.deepEqual(missingTime.value.row.creator, some(payload.msg_sender));
  assert.deepEqual(missingTime.value.row.launchedAtMs, none());
  const report = missingTime.value.row.reportedChanges[0];
  assert.equal(report?.status, "available");
  if (report?.status === "available") {
    assert.deepEqual(report.context.measuredAtMs, none());
    assert.equal(report.context.fetchedAtMs, fetched);
    assert.equal(report.context.source, "clanker");
    assert.equal(report.value.coverage, "unknown");
  }
  for (const patch of [{ admin: "bad" }, { deployed_at: "bad" },
    { related: { market: { marketDataUpdatedAt: "bad" } } },
    ...[1, 4, 12, 24].map(hours => ({ related: { market: { [`priceChangePercent${hours}h`]: "1" } } }))]) {
    assert.equal(decodeCandidate("clanker", { ...payload, ...patch }, fetched).kind, "error");
  }
  const stocks = readCStocks();
  assert.equal(stocks.kind, "ok");
  const stock = stocks.value.rows[0].row;
  assert.equal(stock.price.status, "unavailable");
  assert.deepEqual(stock.reportedChanges, []);
  assert.deepEqual(stock.launchedAtMs, none(), "First mint is not a provider deployment timestamp");
});

test("independent Clanker evidence preserves a BNKR ticker without a retired provider read", async () => {
  const calls: URL[] = [];
  const provider = createProviderReader(backendSettings(), silentLogger, async input => {
    calls.push(new URL(input instanceof Request ? input.url : input));
    return Response.json({ data: [{ ...launch, symbol: "BNKR" }], cursor: null });
  });
  const handler = createCatalogHandler(createCatalogService(provider));
  assert.equal((await request(handler, "sources=clanker,bankr")).status, 400);
  for (const search of ["BNKR", launch.contract_address]) {
    const response = await request(handler, `sources=clanker&q=${search}`);
    if (response.status !== 200) assert.fail("Expected a Clanker lookup");
    assert.deepEqual(response.body.page.rows.map(row => [row.symbol, row.provenance]), [["BNKR", ["clanker"]]]);
  }
  assert.deepEqual(calls.map(url => [url.origin, url.searchParams.get("q")]),
    [["https://www.clanker.world", "BNKR"], ["https://www.clanker.world", launch.contract_address]]);
});
