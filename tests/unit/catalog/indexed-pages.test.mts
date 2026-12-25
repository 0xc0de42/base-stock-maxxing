import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assetDestinationQuery, decodeAssetLoadHttpResponseV2, err, none, ok, some,
  type AssetLoadQuery, type AssetLoadRequestV2, type AssetRow, type AssetSource, type AssetSourceHealth, type Result,
} from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2, type AssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import { SNAPSHOT_LIMIT } from "../../../backend/src/assets/load.js";
import type { AssetCollection, CollectionRead } from "../../../backend/src/assets/collection.js";
import type { ClankerLaunch, ClankerReader } from "../../../backend/src/catalog/indexer/contract.js";
import { deployments, earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.js";
import { openClankerIndex } from "../../../backend/src/catalog/indexer/storage.js";
import { silentLogger } from "../../helpers/log.mts";

const scope = { chainId: 8453, deploymentId: "base" };
const clanker: AssetLoadQuery = { ...assetDestinationQuery(scope, "clanker"), sort: "interleaved-discovery" };
const all: AssetLoadQuery = { ...assetDestinationQuery(scope, "all"), sort: "interleaved-discovery" };
const address = (i: number) => "0x" + i.toString(16).padStart(40, "0");
const hash = (i: number) => "0x" + i.toString(16).padStart(64, "0");
const absent = { status: "unavailable", reason: "not-reported" } as const;
function success<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}
function launch(i: number): ClankerLaunch {
  const { factory, version } = deployments[0];
  return { chainId: 8453, token: address(i), factory, version, blockNumber: earliestDeploymentBlock + i, blockHash: hash(i),
    transactionHash: hash(i), transactionIndex: 1, logIndex: 1, positionId: none(), pairType: none(),
    name: i === 7 ? none() : some(i === 12 ? "Deep Quarry" : "Launch " + i), symbol: i === 7 ? none() : some("DUP") };
}
function local(i: number, source: AssetSource): AssetRow {
  return { identity: { chainId: 8453, address: address(i) }, execution: { kind: "source-chain" },
    classification: source === "fusion" ? "fusion-portfolio" : source === "stocks" ? "stock-token" : "token",
    provenance: [source], metadata: { name: "Local " + i, symbol: "XYZ", image: none(), createdAtMs: none(), creator: none() },
    valuation: { primary: absent, alternatives: [] }, holders: absent, volume24h: absent, supplyValue: absent,
    returns: { "1h": absent, "4h": absent, "12h": absent, "24h": absent },
    capabilities: { status: "unverified", deploymentId: "base" },
    extension: source === "fusion" ? { kind: "fusion", backing: absent, backingChange7d: absent } : { kind: "none" } };
}
function collection(rows: AssetRow[] = []): AssetCollection {
  const sources = all.filters.sources.map((source): AssetSourceHealth => ({
    source, status: "healthy", reason: none(), fetchedAtMs: some(10), enumeration: "complete", refresh: "idle",
  }));
  return { rows, execution: { kind: "source-chain" }, sources, dataRevision: "r1", createdAtMs: 10,
    clankerRanking: rows.filter(row => row.provenance.includes("clanker")).map(row => row.identity.address) };
}
async function load(service: AssetLoadServiceV2, request: AssetLoadRequestV2) {
  const result = success(decodeAssetLoadHttpResponseV2(await service(request)));
  if (result.status !== 200) assert.fail(JSON.stringify(result.body));
  return result.body;
}
async function first(service: AssetLoadServiceV2, query: AssetLoadQuery, search = "") {
  const response = await load(service, { version: 2, kind: "query", query: { ...query, filters: { ...query.filters, search } } });
  if (response.kind !== "query") assert.fail();
  return response.snapshot;
}

test("indexed v2 pages pin 100,000 launches, search past 20,000 and recover a deep anchor after restart", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  for (let i = 0; i < 100_000; i += 1_000)
    success(db.record(Array.from({ length: 1_000 }, (_, j) => launch(i + j + 1))));
  const revision = success(db.reader.status()).revision;
  assert.equal(success(db.reader.lookup(revision, Array.from({ length: 1200 }, (_, i) => address(i + 1)))).length, 1200);
  const source = collection();
  const read: CollectionRead = async () => ok(source);
  const limits: number[] = [];
  const reader: ClankerReader = { ...db.reader, search(query) { limits.push(query.limit); return db.reader.search(query); } };
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, index: reader });
  const baseline = performance.now();
  await first(createAssetLoadServiceV2(read, { logger: silentLogger }), clanker);
  const started = performance.now(), heap = process.memoryUsage().heapUsed;
  const initial = await first(service, clanker);
  t.diagnostic("First page with empty provider fixture " + (started - baseline).toFixed(1) + " ms, indexed " +
    (performance.now() - started).toFixed(1) + " ms, observed heap delta " + (process.memoryUsage().heapUsed - heap) + " bytes");
  assert.deepEqual(initial.total, none());
  assert.equal(initial.sources[0].enumeration, "partial");
  assert.equal(initial.pages.length, 1);
  if (initial.nextCursor.kind !== "some") assert.fail();
  const next = { version: 2, kind: "continue", query: clanker, snapshotId: initial.snapshotId,
    cursor: initial.nextCursor.value, count: 3 } as const;
  success(db.record([launch(100_001)]));
  const continued = await load(service, next);
  if (continued.kind !== "continue") assert.fail();
  assert.equal(continued.snapshot.pages.length, 3);
  assert.deepEqual([...initial.pages, ...continued.snapshot.pages].flatMap(page => page.rows.map(row => row.identity.address)),
    Array.from({ length: 200 }, (_, i) => address(100_000 - i)));
  assert.deepEqual(limits, [50, 150]);
  const check = await load(service, { version: 2, kind: "check", query: clanker, snapshotId: initial.snapshotId,
    dataRevision: initial.dataRevision, orderRevision: initial.orderRevision, addresses: [address(99_900)] });
  if (check.kind !== "check") assert.fail();
  assert.equal(check.status, "replacement");
  assert.equal((await service({ ...next, query: all })).status, 409);
  assert.equal((await service({ ...next, cursor: next.cursor + "a" })).status, 409);
  const restarted = createAssetLoadServiceV2(read, { logger: silentLogger, index: reader });
  assert.equal((await restarted(next)).status, 409);
  for (const query of [all, clanker]) {
    const found = await first(restarted, query, "  QuArR  ");
    assert.deepEqual(found.pages[0].rows.map(row => row.identity.address), [address(12)]);
    assert.equal(found.exhausted, true);
    assert.equal((await first(restarted, query, address(7))).pages[0].rows[0].metadata.symbol, address(7));
  }
  const refresh = await load(restarted, { version: 2, kind: "refresh", query: clanker, anchors: [address(200_000), address(12)] });
  if (refresh.kind !== "refresh" || refresh.snapshot.previousCursor.kind !== "some") assert.fail();
  assert.equal(refresh.snapshot.pages[0].index, 1999);
  assert.equal(refresh.snapshot.pages[0].rows[39].identity.address, address(12));
  const back = await load(restarted, { ...next, snapshotId: refresh.snapshot.snapshotId, cursor: refresh.snapshot.previousCursor.value, count: 1 });
  if (back.kind !== "continue") assert.fail();
  assert.deepEqual(back.snapshot.nextCursor, some(refresh.snapshot.pages[0].cursor));
  assert.equal(back.snapshot.pages[0].rows[49].identity.address, address(52));
  assert.equal(Math.max(...limits), 150);
  success(db.rewind(earliestDeploymentBlock + 99_000));
  assert.equal((await service(next)).status, 409);
});

test("All interleaves unique owners, uses ranked observations and preserves approved identities and Trending", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record(Array.from({ length: 99 }, (_, i) => launch(i + 1)), { from: earliestDeploymentBlock, to: earliestDeploymentBlock + 99, hash: hash(99) }));
  success(db.observeHead(earliestDeploymentBlock + 99));
  const observed = local(97, "clanker");
  observed.holders = { status: "available", value: { count: "0", methodology: "positive-balance-addresses" },
    context: { source: "clanker", fetchedAtMs: 10, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } } };
  const source = collection([local(99, "fusion"), local(98, "stocks"), observed, local(100, "clanker"), local(101, "clanker")]);
  source.approvedClankerAddresses = [address(101)];
  const read: CollectionRead = async ({ sources: requested }) => ok({ ...source, rows: source.rows.filter(row =>
    !requested || row.provenance.some(s => requested.includes(s))) });
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, index: db.reader });
  const body = await load(service, { version: 2, kind: "bootstrap", scope });
  if (body.kind !== "bootstrap") assert.fail();
  const { all: mixed, trending } = body.destinations;
  if (mixed.status !== "ready" || trending.status !== "ready") assert.fail();
  assert.equal(mixed.snapshot.query.sort, "newest");
  assert.equal(mixed.snapshot.pages[0].rows[0].identity.address, address(97));
  const snapshot = await first(service, all);
  const firstRows = snapshot.pages[0].rows;
  assert.deepEqual(firstRows.slice(0, 4).map(row => row.identity.address), [99, 97, 98, 96].map(address));
  assert.deepEqual(firstRows[0].provenance, ["fusion", "clanker"]);
  assert.equal(firstRows[0].metadata.name, "Local 99");
  assert.deepEqual(firstRows[2].provenance, ["stocks", "clanker"]);
  assert.deepEqual(firstRows[1].holders, observed.holders);
  assert.deepEqual(trending.snapshot.pages[0].rows.map(row => row.identity.address), [97, 98, 100, 101].map(address));
  assert.deepEqual(snapshot.total, some(100));
  if (snapshot.nextCursor.kind !== "some") assert.fail();
  const next = await load(service, { version: 2, kind: "continue", query: all, snapshotId: snapshot.snapshotId,
    cursor: snapshot.nextCursor.value, count: 3 });
  if (next.kind !== "continue") assert.fail();
  const rows = [...firstRows, ...next.snapshot.pages[0].rows];
  assert.equal(new Set(rows.map(row => row.identity.address)).size, 100);
  assert.equal(next.snapshot.exhausted, true);
  assert.equal(rows.at(-1)?.identity.address, address(101));
  assert.equal((await first(service, all, "cstocks")).pages[0].rows[0].identity.address, address(98));
  assert.equal((await first(service, all, "launch 99")).pages[0].rows[0].classification, "fusion-portfolio");
  const named = await first(service, { ...all, sort: "name" }, "local");
  assert.deepEqual(named.pages[0].rows.map(row => row.identity.address), [101, 98, 99].map(address));
  source.dataRevision = "r2";
  observed.holders = absent;
  const changed = await load(service, { version: 2, kind: "check", query: all, snapshotId: snapshot.snapshotId,
    dataRevision: snapshot.dataRevision, orderRevision: snapshot.orderRevision, addresses: [address(97)] });
  if (changed.kind !== "check") assert.fail();
  assert.equal(changed.status, "metrics");
  assert.deepEqual(changed.rows[0].holders, absent);
  const offline = createAssetLoadServiceV2(read, { logger: silentLogger, index: { ...db.reader, status: () => err({ code: "STORAGE", cause: new Error("disk I/O error") }) } });
  const partial = await first(offline, all);
  assert.deepEqual(partial.total, none());
  assert.equal(partial.sources.find(s => s.source === "clanker")?.status, "unavailable");
  assert.deepEqual(partial.pages[0].rows.map(row => row.identity.address), [99, 98].map(address));
  assert.equal((await offline({ version: 2, kind: "query", query: clanker })).status, 503);
});

test("indexed lookup works during outages and failed continuations can retry without skipping a page", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record(Array.from({ length: 60 }, (_, i) => launch(i + 1))));
  const source = collection();
  source.sources = source.sources.map(item => ({ ...item, status: "unavailable", reason: some("upstream-failure") }));
  const read: CollectionRead = async ({ allowMissingClanker }) => allowMissingClanker ? ok(source)
    : err({ code: "ASSETS_UNAVAILABLE", sources: source.sources });
  let offline = false;
  const reader: ClankerReader = { ...db.reader, search(query) {
    return offline ? err({ code: "STORAGE", cause: new Error("disk I/O error") }) : db.reader.search(query);
  } };
  const service = createAssetLoadServiceV2(read, { logger: silentLogger, index: reader });
  const lookup = await load(service, { version: 2, kind: "lookup", scope, addresses: [address(7), address(61)] });
  if (lookup.kind !== "lookup") assert.fail();
  assert.equal(lookup.rows.length, 1);
  assert.equal(lookup.rows[0].identity.address, address(7));
  assert.equal(lookup.rows[0].valuation.primary.status, "unavailable");
  assert.equal(lookup.launchHints?.[0].txHash, hash(7));
  const snapshot = await first(service, clanker, "du");
  assert.equal(snapshot.sources[0].status, "stale");
  if (snapshot.nextCursor.kind !== "some") assert.fail();
  const continuation = { version: 2, kind: "continue", query: snapshot.query, snapshotId: snapshot.snapshotId,
    cursor: snapshot.nextCursor.value, count: 1 } as const;
  offline = true;
  assert.equal((await service(continuation)).status, 503);
  offline = false;
  const retried = await load(service, continuation);
  if (retried.kind !== "continue") assert.fail();
  assert.equal(retried.snapshot.pages[0].rows.length, 9);
  assert.equal(retried.snapshot.exhausted, true);
  assert.deepEqual(retried.snapshot.nextCursor, none());
  assert.equal(retried.snapshot.sources[0].refresh, "refreshing");
  for (let i = 0; i < SNAPSHOT_LIMIT; i++) await first(service, clanker, address(i + 1));
  assert.equal((await service(continuation)).status, 409);
});

test("recent route candidates lead discovery once without overriding explicit sorts, search or eligibility", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record([launch(1), launch(2), launch(3)]));
  const hints: string[] = [];
  const service = createAssetLoadServiceV2(async () => ok(collection([local(4, "fusion"), local(5, "stocks")])), {
    logger: silentLogger,
    index: { ...db.reader, preferredAddresses: () => [address(1), address(1), address(99)],
      prioritizeRoutes: addresses => hints.push(...addresses) },
  });
  const page = (await first(service, all)).pages[0];
  assert.deepEqual(page.rows.map(row => row.identity.address), [4, 1, 5, 3, 2].map(address));
  assert.equal(page.rows[1].capabilities.status, "unverified");
  assert.deepEqual(hints, [address(3), address(2)]);
  assert.equal((await first(service, { ...clanker, sort: "newest" })).pages[0].rows[0].identity.address, address(3));
  const search = await first(service, clanker, "Launch 2");
  assert.deepEqual(search.pages[0].rows.map(row => row.identity.address), [address(2)]);
});

test("stocks that can't be bought come after every indexed launch", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record([launch(1), launch(2), launch(3)], { from: earliestDeploymentBlock, to: earliestDeploymentBlock + 3, hash: hash(3) }));
  success(db.observeHead(earliestDeploymentBlock + 3));
  const blocked = [local(6, "stocks"), local(7, "stocks")];
  for (const row of blocked) {
    row.metadata.name = "A first name";
    row.capabilities = { status: "unavailable", deploymentId: "base", reason: "route-unavailable" };
  }
  const service = createAssetLoadServiceV2(async () => ok(collection([...blocked, local(4, "fusion"), local(5, "stocks")])),
    { logger: silentLogger, index: db.reader });
  for (const sort of ["interleaved-discovery", "newest", "name"] as const) {
    const snapshot = await first(service, { ...all, sort });
    assert.deepEqual(snapshot.total, some(7));
    const listed = snapshot.pages[0].rows.map(row => row.identity.address);
    assert.deepEqual(listed.slice(-2), [6, 7].map(address), sort);
    assert.equal(new Set(listed).size, 7);
  }
});

test("fork picker joins current probes to verified compatible launches on every listing path", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record([launch(1), launch(2), launch(3), launch(4)]));
  const source = collection([1, 2, 3, 4, 5].map(i => local(i, "clanker")));
  source.execution = { kind: "fork", instanceId: "local", chainId: 31337, sourceChainId: 8453,
    forkBlock: { number: String(launch(3).blockNumber), hash: launch(3).blockHash } };
  source.requiresRouteProbe = true;
  source.rows.forEach(row => { row.execution = source.execution; });
  source.approvedClankerAddresses = [address(2)];
  let eligible = [1, 3, 4, 5];
  const service = createAssetLoadServiceV2(async () => ok(source), { logger: silentLogger, index: {
    ...db.reader, eligibleRoutes: async () => ({ block: some({ number: earliestDeploymentBlock + 10, hash: hash(10) }), addresses: eligible.map(address) }),
  } });
  const trending = assetDestinationQuery(scope, "trending");
  for (const query of [clanker, all, trending, { ...clanker, sort: "name" as const }]) {
    const snapshot = await first(service, query);
    assert.deepEqual(snapshot.total, none());
    assert.deepEqual(snapshot.pages[0].rows.map(row => row.identity.address), [1, 3].map(address));
  }
  const newest = (await first(service, { ...clanker, sort: "newest" })).pages[0].rows;
  assert.deepEqual(newest.map(row => row.identity.address), [3, 1].map(address));
  for (const search of ["launch 2", address(2), address(4), address(5)]) {
    assert.deepEqual((await first(service, clanker, search)).pages[0].rows, []);
  }
  assert.deepEqual((await first(service, clanker, "DUP")).pages[0].rows.map(row => row.identity.address), [1, 3].map(address));
  const lookup = await load(service, { version: 2, kind: "lookup", scope, addresses: [1,2,3,4,5].map(address) });
  if (lookup.kind !== "lookup") assert.fail();
  assert.deepEqual(lookup.rows.map(row => row.identity.address), [1, 3].map(address));
  assert.deepEqual(lookup.launchHints?.map(hint => hint.token).sort(), [1, 3].map(address));
  source.execution.forkBlock.hash = hash(99);
  assert.deepEqual((await first(service, clanker, "launch 3")).pages[0].rows, []);
  eligible = [2];
  assert.deepEqual((await first(service, clanker, address(2))).pages[0].rows.map(row => row.identity.address), [address(2)]);
  const offline = createAssetLoadServiceV2(async () => ok(source), { logger: silentLogger });
  assert.equal((await offline({ version: 2, kind: "query", query: clanker })).status, 503);
  assert.deepEqual((await first(offline, all)).pages[0].rows, []);
});

test("fork pagination pins successful probes, rejects a stale cursor, then enumerates the new head exactly once", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  const launches = Array.from({ length: 240 }, (_, i) => launch(i + 1));
  success(db.record(launches));
  const source = collection();
  source.execution = { kind: "fork", instanceId: "local", chainId: 31337, sourceChainId: 8453,
    forkBlock: { number: String(earliestDeploymentBlock + 300), hash: hash(300) } };
  let head = 301;
  const addresses = () => launches.filter(l => Number(BigInt(l.token)) % 2 === head % 2).map(l => l.token);
  const service = createAssetLoadServiceV2(async () => ok(source), { logger: silentLogger, index: {
    ...db.reader, eligibleRoutes: async () => ({ block: some({ number: earliestDeploymentBlock + head, hash: hash(head) }), addresses: addresses() }),
  } });
  const old = await first(service, clanker);
  if (old.nextCursor.kind !== "some") assert.fail();
  head++;
  assert.equal((await service({ version: 2, kind: "continue", query: clanker, snapshotId: old.snapshotId,
    cursor: old.nextCursor.value, count: 3 })).status, 409);
  const fresh = await first(service, clanker);
  if (fresh.nextCursor.kind !== "some") assert.fail();
  const next = await load(service, { version: 2, kind: "continue", query: clanker, snapshotId: fresh.snapshotId,
    cursor: fresh.nextCursor.value, count: 3 });
  if (next.kind !== "continue") assert.fail();
  assert.deepEqual([...fresh.pages, ...next.snapshot.pages].flatMap(page => page.rows.map(row => row.identity.address)), addresses());
});

test("picker rows and lookups carry the stored pair and omit one that has not been read", async t => {
  const db = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  t.after(() => success(db.close()));
  success(db.record([{ ...launch(1), pairType: some("USDC") }, { ...launch(2), pairType: some("WETH") }, launch(3)]));
  const service = createAssetLoadServiceV2(async () => ok(collection([local(2, "clanker")])), { logger: silentLogger, index: db.reader });
  const expected = [[1, "USDC"], [2, "WETH"], [3, undefined]];
  const rows = (await first(service, clanker)).pages[0].rows;
  assert.deepEqual(rows.map(row => [Number(row.identity.address), row.pairType]).sort(), expected);
  const lookup = await load(service, { version: 2, kind: "lookup", scope, addresses: [1, 2, 3].map(address) });
  if (lookup.kind !== "lookup") assert.fail();
  assert.deepEqual(lookup.rows.map(row => [Number(row.identity.address), row.pairType]).sort(), expected);
});
