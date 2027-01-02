import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  assetDestinationQuery, decodeAssetLoadRequestV2, none, ok, some, err, type AssetLoadQuery,
  type AssetLoadRequestV2, type AssetRow, type AssetSnapshotV2,
} from "@fusion/catalog-contracts";
import { readClankerPaths } from "../../../frontend/src/fusion/index/clankerPaths.ts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import type { AssetCollection } from "../../../backend/src/assets/collection.js";
import { createAssetClient, type AssetClient } from "../../../frontend/src/fusion/assets/client.js";
import { createAssetHoldings } from "../../../frontend/src/fusion/assets/holdings.js";
import { createAssetStore, type AssetDataValue } from "../../../frontend/src/fusion/assets/store.js";
import { createAssetCatalog } from "../../../frontend/src/fusion/assets/catalog.js";
import { assetPickerQuery, assetViewQuery, assetRowToCandidate, assetCandidateRegistry } from "../../../frontend/src/fusion/assets/views.js";
import { restoreLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.js";
import { mergeWindow } from "../../../frontend/src/fusion/assets/window.js";
import { silentLogger } from "../../helpers/log.mts";
const query = assetDestinationQuery({ chainId: 8453, deploymentId: "base" }, "clanker");
const missing = { status: "unavailable", reason: "integration-missing" } as const;
function row(index: number): AssetRow {
  return { identity: { chainId: 8453, address: `0x${index.toString(16).padStart(40, "0")}` }, execution: { kind: "source-chain" }, classification: "token",
    metadata: { name: `Token ${index}`, symbol: "T", image: none(), creator: none(), createdAtMs: none() }, provenance: ["clanker"], valuation: { primary: missing, alternatives: [] },
    returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing }, supplyValue: missing, volume24h: missing, holders: missing,
    capabilities: { status: "unverified", deploymentId: "base" }, extension: { kind: "none" } };
}

function fixture(count = 350) {
  const rows = Array.from({ length: count }, (_, i) => row(i + 1));
  const source: AssetCollection = {
    rows, sources: [{ source: "clanker", status: "healthy", reason: none(), fetchedAtMs: some(10), enumeration: "complete", refresh: "idle" }],
    dataRevision: "revision", createdAtMs: 10, execution: { kind: "source-chain" },
    clankerRanking: rows.map(item => item.identity.address).reverse(),
  };
  const create = () => createAssetLoadServiceV2(async () => ok(source), { logger: silentLogger });
  let load = create();
  const requests: AssetLoadRequestV2[] = [];
  const client = createAssetClient(async (url, init) => {
    assert.equal(url, "/api/v1/load"); assert.equal(init?.method, "POST");
    const request = decodeAssetLoadRequestV2(JSON.parse(String(init?.body)));
    assert.equal(request.kind, "ok");
    requests.push(request.value);
    const response = await load(request.value);
    return Response.json(response.body, { status: response.status });
  });
  return { source, client, requests, restart: () => { load = create(); } };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function page(view: AssetDataValue) { assert.equal(view.page.kind, "some"); return view.page.value; }
function metadata(view: AssetDataValue) { assert.equal(view.snapshot.kind, "some"); return view.snapshot.value; }

test("asset reads keep the signed-in Preview session on the same origin", async () => {
  const requests: Request[] = [];
  const client = createAssetClient(async (url, init) => {
    requests.push(new Request(new URL(String(url), "https://preview.example"), init));
    return Response.json({ code: "STALE_CURSOR" }, { status: 409 });
  });
  await client.read({ version: 2, kind: "query", query }, new AbortController().signal);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://preview.example/api/v1/load");
  assert.equal(requests[0]?.credentials, "same-origin");
  assert.equal(requests[0]?.redirect, "error");
});

test("asset client rejects malformed responses, oversized lookups, cancellation and source outages", async () => {
  const signal = new AbortController().signal;
  const request = { version: 2, kind: "query", query } as const;
  const invalid = createAssetClient(async () => Response.json({ rows: [] }));
  assert.deepEqual(await invalid.read(request, signal), err({ code: "INVALID_CONTRACT" }));
  const outage = createAssetClient(async () => { throw new Error("offline"); });
  assert.deepEqual(await outage.read(request, signal), err({ code: "NETWORK_ERROR" }));
  const aborted = new AbortController(); aborted.abort();
  assert.deepEqual(await outage.read(request, aborted.signal), err({ code: "CANCELLED" }));
  const stale = createAssetClient(async () => Response.json({ code: "STALE_CURSOR" }, { status: 409 }));
  assert.deepEqual(await stale.read({ version: 2, kind: "continue", query, snapshotId: "old", cursor: "old", count: 1 }, signal), err({ code: "STALE_CURSOR" }));
  assert.deepEqual(await invalid.read({ ...request, query: { ...query, filters: { search: "", sources: [] } } }, signal), err({ code: "INVALID_QUERY" }));
  const unavailable = { code: "ASSETS_UNAVAILABLE", sources: [{ source: "clanker", status: "unavailable", reason: some("upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" }] };
  const failedSource = createAssetClient(async () => Response.json(unavailable, { status: 503 }));
  assert.deepEqual(await failedSource.read(request, signal), err(unavailable));
  assert.deepEqual(await invalid.read({ version: 2, kind: "lookup", scope: query.scope,
    addresses: Array.from({ length: 11 }, (_, i) => row(i).identity.address) }, signal), err({ code: "INVALID_QUERY" }));
});
test("empty, short and page-boundary queries stop at exhaustion", async () => {
  for (const count of [0, 1, 49, 50, 51, 150, 200, 201]) {
    const { client, requests } = fixture(count);
    const store = createAssetStore(query, client);
    store.activate(); await settle();
    const view = store.getSnapshot();
    assert.equal(view.pages.flatMap(p => p.rows).length, Math.min(count, 200));
    assert.equal(requests.length, count <= 50 ? 1 : 2);
    assert.equal(view.canNext, count > 50);
    assert.equal(metadata(view).exhausted, count <= 200);
    store.pause();
  }
});
test("active window keeps N through N+3, evicts after 1,000 rows and replays earlier cursors", async () => {
  const { client, requests } = fixture(1_001);
  const store = createAssetStore(query, client);
  store.activate(); await settle();
  const initial = store.getSnapshot().pages;
  assert.equal(initial.length, 4);
  assert.equal(requests[1].kind === "continue" && requests[1].count, 3);
  for (let i = 1; i <= 20; i++) {
    store.getSnapshot().next();
    assert.equal(page(store.getSnapshot()).index, i);
    await settle();
    assert.equal(store.getSnapshot().pages.at(-1)?.index, Math.min(20, i + 3));
    assert.ok(store.getSnapshot().pages.flatMap(p => p.rows).length <= 1_000);
  }
  assert.equal(store.getSnapshot().canNext, false);
  assert.equal(store.getSnapshot().pages[0].index, 1);
  for (let i = 19; i >= 0; i--) {
    store.getSnapshot().previous();
    await settle();
    assert.equal(page(store.getSnapshot()).index, i);
  }
  assert.deepEqual(page(store.getSnapshot()), initial[0]);
  assert.equal(requests.at(-1)?.kind, "continue");
  store.pause();
});
test("Discover ticker survives eviction, follows price reversals and only reranks on an accepted anchored refresh", async () => {
  const { client, source, requests } = fixture(1_050);
  source.sources[0].source = "fusion";
  for (const item of source.rows) {
    item.classification = "fusion-portfolio";
    item.provenance = ["fusion"];
    item.extension = { kind: "fusion", backing: missing, backingChange7d: missing };
  }
  const discover = assetDestinationQuery(query.scope, "discover");
  let failRefresh = false;
  const store = createAssetStore(discover, { async read(input, signal) {
    return failRefresh && input.kind === "refresh" ? err({ code: "NETWORK_ERROR" }) : client.read(input, signal);
  } });
  const ids = (rows: AssetRow[]) => rows.map(item => item.identity.address);
  const ranks = () => ids(store.getSnapshot().ticker);
  const accepted = ids(source.rows.slice(0, 10));
  store.activate(); await settle();
  assert.deepEqual(ranks(), accepted);
  for (let i = 1; i <= 20; i++) {
    store.getSnapshot().onLeadingRow(source.rows[i * 50 + 6].identity.address, -9);
    await settle();
    assert.equal(page(store.getSnapshot()).index, i);
    assert.deepEqual(ranks(), accepted);
  }
  assert.equal(store.getSnapshot().pages[0].index, 1);
  const price: AssetRow["valuation"]["primary"] = { status: "available",
    value: { amount: "2.75", currency: "USD", basis: "market-price", valuationMethod: "spot" },
    context: { source: "fusion", fetchedAtMs: 11, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } } };
  source.rows[1].valuation.primary = price;
  source.rows[1000].valuation.primary = price;
  const before = requests.length;
  store.check(); await settle();
  assert.deepEqual(requests.slice(before).map(r => r.kind), ["check"]);
  assert.deepEqual(store.getSnapshot().ticker[1].valuation.primary, price);
  assert.deepEqual(page(store.getSnapshot()).rows[0].valuation.primary, price);
  source.rows[1].valuation.primary = missing;
  store.getSnapshot().previous(); await settle();
  assert.deepEqual(store.getSnapshot().ticker[1].valuation.primary, missing);
  source.rows[1].valuation.primary = price;
  store.getSnapshot().next(); await settle();
  assert.deepEqual(store.getSnapshot().ticker[1].valuation.primary, price);
  store.getSnapshot().onLeadingRow(source.rows[1006].identity.address, -9);
  const anchor = store.getSnapshot().anchor;
  source.rows.shift();
  source.dataRevision = "replacement";
  store.check(); await settle();
  assert.equal(store.getSnapshot().refreshAvailable, true);
  assert.deepEqual(ranks(), accepted);
  failRefresh = true;
  store.getSnapshot().refresh(); await settle();
  assert.equal(store.getSnapshot().state.status, "retained-error");
  assert.deepEqual(ranks(), accepted);
  failRefresh = false;
  store.getSnapshot().refresh(); await settle();
  assert.equal(store.getSnapshot().refreshAvailable, false);
  assert.equal(page(store.getSnapshot()).index, 20);
  assert.deepEqual(store.getSnapshot().anchor, anchor);
  assert.deepEqual(ranks(), ids(source.rows.slice(0, 10)));
  assert.deepEqual(store.getSnapshot().ticker[0].valuation.primary, price);
  assert.equal(requests.filter(r => r.kind === "query").length, 1);
  source.rows[0].valuation.primary = missing;
  store.check(); await settle();
  for (let i = 19; i >= 0; i--) {
    store.getSnapshot().previous(); await settle();
    assert.equal(page(store.getSnapshot()).index, i);
    assert.deepEqual(ranks(), ids(source.rows.slice(0, 10)));
  }
  assert.deepEqual(page(store.getSnapshot()).rows.slice(0, 10), store.getSnapshot().ticker);
  assert.deepEqual(store.getSnapshot().ticker[0].valuation.primary, missing);
  store.pause();
  store.reset();
  assert.deepEqual(ranks(), []);
});
test("subscriptions share one bootstrap, cache inactive tabs and only replenish the activated query", async () => {
  const { client, requests, source: initial } = fixture();
  const stock: AssetRow = { ...row(400), classification: "stock-token", provenance: ["stocks"] };
  initial.rows.push(stock);
  initial.sources.push({ ...initial.sources[0], source: "stocks" });
  const catalog = createAssetCatalog(query.scope, client);
  const all = assetDestinationQuery(query.scope, "all");
  const trending = assetDestinationQuery(query.scope, "trending");
  const stopFirst = catalog.subscribe(query, () => {});
  const stopSecond = catalog.subscribe(query, () => {});
  try {
    await settle();
    assert.deepEqual(requests.map(r => r.kind), ["bootstrap", "continue"]);
    assert.equal(catalog.getSnapshot(all).pages.length, 1);
    assert.equal(catalog.getSnapshot(query).pages.length, 4);
    assert.deepEqual(page(catalog.getSnapshot(trending)).rows.slice(0, 3), [row(350), stock, row(349)]);
    assert.deepEqual(page(catalog.getSnapshot(assetDestinationQuery(query.scope, "stocks"))).rows, [stock]);
    assert.equal(assetRowToCandidate(stock).category, "stock");
    catalog.getSnapshot(query).next();
    await settle();
    stopFirst();
    const stopAll = catalog.subscribe(all, () => {});
    try {
      await settle();
      assert.equal(catalog.getSnapshot(all).pages.length, 4);
      assert.equal(page(catalog.getSnapshot(query)).index, 1);
      assert.equal(requests.filter(r => r.kind === "bootstrap").length, 1);
    } finally { stopAll(); }
  } finally { stopSecond(); }

  // Hold every external view while Discover completes. The consumer must honor the server's hydration interval.
  const { source } = fixture(2);
  const fusion = row(100);
  fusion.classification = "fusion-portfolio";
  fusion.provenance = ["fusion"];
  fusion.extension = { kind: "fusion", backing: missing, backingChange7d: missing };
  source.rows.push(fusion);
  source.sources.push({ ...source.sources[0], source: "fusion" });
  let release: (() => void) | undefined;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const delayed = createAssetLoadServiceV2(async ({ sources }) => {
    if (sources?.includes("clanker")) await blocked;
    return ok(source);
  }, { logger: silentLogger, budgets: { readinessMs: 1, deadlineMs: 5_000 } });
  const calls: string[] = [];
  const pending = createAssetCatalog(query.scope, createAssetClient(async (_url, init) => {
    const result = await delayed(JSON.parse(String(init?.body)));
    if (result.status === 200) {
      calls.push(result.body.kind);
      if (result.body.kind === "bootstrap" && result.body.hydration.kind === "some") result.body.hydration.value.retryAfterMs = 50;
    }
    return Response.json(result.body, { status: result.status });
  }));
  const discover = assetDestinationQuery(query.scope, "discover");
  const unsubscribe = pending.subscribe(discover, () => {});
  try {
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(pending.getSnapshot(query).state.status, "loading");
    assert.equal(page(pending.getSnapshot(discover)).rows[0].identity.address, fusion.identity.address);
    assert.deepEqual(pending.getSnapshot(discover).ticker, [fusion]);
    const snapshot = metadata(pending.getSnapshot(discover));
    release?.();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(pending.getSnapshot(query).state.status, "ready");
    assert.deepEqual(calls, ["bootstrap", "hydrate"]);
    assert.equal(metadata(pending.getSnapshot(discover)).snapshotId, snapshot.snapshotId);
  } finally { release?.(); unsubscribe(); }
});
test("paused reads ignore superseded replies even when the transport ignores abort", async () => {
  const { client } = fixture(1);
  let release: (() => void) | undefined;
  let oldSignal: AbortSignal | undefined;
  const store = createAssetStore(query, { async read(request, signal) {
    oldSignal = signal;
    const reply = await client.read(request, signal);
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  } });
  store.activate(); await settle();
  store.pause();
  assert.equal(oldSignal?.aborted, true);
  release?.(); await settle();
  assert.equal(store.getSnapshot().page.kind, "none");
});
test("refresh retains current rows on error and a restarted server recovers around the leading identity", async () => {
  const { client, restart, requests } = fixture();
  let failed = false;
  const adapter: AssetClient = { read(request, signal) { return failed ? Promise.resolve(err({ code: "NETWORK_ERROR" })) : client.read(request, signal); } };
  const store = createAssetStore(query, adapter);
  store.activate(); await settle();
  const initial = store.getSnapshot();
  const anchor = row(74).identity.address;
  initial.onLeadingRow(anchor, -14); await settle();
  const original = store.getSnapshot().pages;
  failed = true;
  store.getSnapshot().refresh(); await settle();
  assert.equal(store.getSnapshot().state.status, "retained-error");
  assert.deepEqual(store.getSnapshot().pages, original);
  failed = false;
  restart();
  store.check(); await settle();
  assert.equal(store.getSnapshot().state.status, "ready");
  assert.notEqual(metadata(store.getSnapshot()).snapshotId, metadata(initial).snapshotId);
  assert.deepEqual(store.getSnapshot().anchor, some({ address: anchor, offsetPx: -14 }));
  assert.equal(page(store.getSnapshot()).index, 1);
  assert.equal(requests.filter(r => r.kind === "refresh").length, 1);
  assert.ok(store.getSnapshot().canPrevious);
  store.pause();

  let recoveries = 0;
  const unstable = createAssetStore(query, { async read(request, signal) {
    if (request.kind === "refresh") recoveries++;
    if (request.kind === "continue") return err({ code: "STALE_CURSOR" });
    return client.read(request, signal);
  } });
  unstable.activate(); await settle();
  assert.equal(recoveries, 1);
  assert.deepEqual(unstable.getSnapshot().state, { status: "retained-error", error: { code: "STALE_CURSOR" } });
  unstable.pause();
});
test("metric checks update retained rows without retrying a failed continuation", async () => {
  const { client, source, restart } = fixture();
  const calls: AssetLoadRequestV2["kind"][] = [];
  let rejectPage = true;
  const store = createAssetStore(query, { async read(request, signal) {
    calls.push(request.kind);
    if (rejectPage && request.kind === "continue") return err({ code: "NETWORK_ERROR" });
    return client.read(request, signal);
  } });
  store.activate(); await settle();
  const failure = { status: "retained-error", error: { code: "NETWORK_ERROR" } };
  assert.deepEqual(store.getSnapshot().state, failure);
  const address = page(store.getSnapshot()).rows[0].identity.address;
  source.rows[0].holders = { status: "unavailable", reason: "not-reported" };
  source.dataRevision = "new metrics";
  store.check(); await settle();
  assert.deepEqual(calls, ["query", "continue", "check"]);
  assert.deepEqual(store.getSnapshot().state, failure);
  assert.equal(page(store.getSnapshot()).rows[0].identity.address, address);
  assert.deepEqual(page(store.getSnapshot()).rows[0].holders, source.rows[0].holders);
  store.pause(); store.activate(); await settle();
  restart();
  store.check(); await settle();
  assert.deepEqual(calls, ["query", "continue", "check", "check"]);
  assert.deepEqual(store.getSnapshot().state, failure);
  rejectPage = false;
  store.getSnapshot().refresh(); await settle();
  assert.deepEqual(calls.slice(4), ["refresh", "continue"]);
  assert.equal(store.getSnapshot().state.status, "ready");
  assert.equal(store.getSnapshot().pages.length, 4);
  assert.equal(page(store.getSnapshot()).rows[0].identity.address, address);
  store.pause();
});
test("a successful metric check clears a preceding check failure", async () => {
  const { client } = fixture();
  let rejectCheck = true;
  const store = createAssetStore(query, { async read(request, signal) {
    if (rejectCheck && request.kind === "check") return err({ code: "NETWORK_ERROR" });
    return client.read(request, signal);
  } });
  store.activate(); await settle();
  store.check(); await settle();
  assert.equal(store.getSnapshot().state.status, "retained-error");
  rejectCheck = false;
  store.check(); await settle();
  assert.equal(store.getSnapshot().state.status, "ready");
  store.pause();
});
/** The errors logged from now on, without their time and with only the message of an error. */
function loggedErrors(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, "error", (line: string) => {
    const { time: _time, level: _level, error, ...rest } = JSON.parse(line);
    lines.push({ ...rest, message: error.message });
  });
  return lines;
}
test("a read that throws shows a failure that a refresh clears, and keeps the rows it had", async t => {
  const lines = loggedErrors(t);
  const { client } = fixture();
  let broken: AssetLoadRequestV2["kind"] | undefined = "query";
  const store = createAssetStore(query, { async read(request, signal) {
    if (request.kind === broken) throw new Error("defect");
    return client.read(request, signal);
  } });
  const error = { code: "INVALID_CONTRACT" };
  store.activate(); await settle();
  assert.deepEqual(store.getSnapshot().state, { status: "failed", error });
  broken = undefined;
  store.getSnapshot().refresh(); await settle();
  assert.equal(store.getSnapshot().state.status, "ready");
  const { pages } = store.getSnapshot();
  broken = "check";
  store.check(); await settle();
  assert.deepEqual(store.getSnapshot().state, { status: "retained-error", error });
  assert.equal(store.getSnapshot().pages, pages);
  broken = undefined;
  store.check(); await settle();
  assert.equal(store.getSnapshot().state.status, "ready");
  assert.deepEqual(lines, ["query", "check"].map(kind => ({ event: "assets.read.defect", kind, message: "defect" })));
  store.pause();
});
test("a superseded read that throws leaves the newer read alone", async t => {
  const lines = loggedErrors(t);
  const { client } = fixture();
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const store = createAssetStore(query, { async read(request, signal) {
    if (++reads === 1) { await gate.promise; throw new Error("defect"); }
    return client.read(request, signal);
  } });
  store.activate();
  store.getSnapshot().refresh();
  gate.resolve(); await settle();
  assert.equal(store.getSnapshot().state.status, "ready");
  assert.equal(store.getSnapshot().pages.length, 4);
  assert.equal(lines.length, 1);
  store.pause();
});
test("a first load that throws shows a failure that a refresh clears", async t => {
  const lines = loggedErrors(t);
  const { client } = fixture();
  let broken = true;
  const catalog = createAssetCatalog(query.scope, { async read(request, signal) {
    if (broken) throw new Error("defect");
    return client.read(request, signal);
  } });
  const unsubscribe = catalog.subscribe(query, () => {});
  try {
    await settle();
    assert.deepEqual(catalog.getSnapshot(query).state, { status: "failed", error: { code: "INVALID_CONTRACT" } });
    assert.deepEqual(lines, [{ event: "assets.seed.defect", kind: "bootstrap", message: "defect" }]);
    broken = false;
    catalog.getSnapshot(query).refresh(); await settle();
    assert.equal(catalog.getSnapshot(query).state.status, "ready");
  } finally { unsubscribe(); }
});
test("rapid scrolling coalesces lookahead and refresh cancels the old continuation", async () => {
  const { client } = fixture(500);
  let release: (() => void) | undefined;
  let count = 0;
  let oldSignal: AbortSignal | undefined;
  let block = false;
  const adapter: AssetClient = { async read(request, signal) {
    if (request.kind === "continue" && block) {
      count++; oldSignal = signal;
      await new Promise<void>(resolve => { release = resolve; });
    }
    return client.read(request, signal);
  } };
  const store = createAssetStore(query, adapter);
  store.activate(); await settle();
  block = true;
  store.getSnapshot().next(); store.getSnapshot().next(); store.getSnapshot().next();
  assert.equal(count, 1);
  block = false; release?.(); await settle();
  assert.equal(page(store.getSnapshot()).index, 3);
  assert.equal(store.getSnapshot().pages.at(-1)?.index, 6);
  block = true; store.getSnapshot().next();
  block = false; store.getSnapshot().refresh();
  assert.equal(oldSignal?.aborted, true);
  release?.(); await settle();
  assert.equal(page(store.getSnapshot()).index, 4);
  store.pause();
});
test("live Trending replaces page zero on the next observation, preserving an active scroll", async () => {
  const { client, source } = fixture(110);
  const store = createAssetStore(assetDestinationQuery(query.scope, "trending"), client);
  store.activate(); await settle();
  const before = page(store.getSnapshot()).rows[0].identity.address;
  source.clankerRanking = source.rows.map(item => item.identity.address);
  source.dataRevision = "rank-moved";
  store.check(); await settle();
  const first = page(store.getSnapshot()).rows[0].identity.address;
  assert.notEqual(first, before);
  assert.equal(first, source.rows[0].identity.address);
  assert.equal(store.getSnapshot().refreshAvailable, false);
  store.pause();
});

test("review reads stored Clanker paths in one batch and refuses a missing or revoked path", async () => {
  const { client, source, requests } = fixture(2);
  const addresses = source.rows.map(item => item.identity.address);
  for (const item of source.rows) item.capabilities = {
    status: "verified", deploymentId: "base", funding: true, redemption: true, tokenDecimals: 0, block: { number: "2", hash: "0x" + "01".repeat(32) },
    clankerRoute: { kind: "v3", tokens: ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", `0x${item.identity.address.slice(2)}`], fees: [3000] },
  };
  const read = () => readClankerPaths(client, query.scope, addresses, new AbortController().signal);
  const result = await read();
  assert.equal(result.kind, "ok");
  assert.deepEqual([...result.value.keys()], addresses);
  assert.deepEqual(result.value.get(addresses[0])?.metadata, { name: "Token 1", symbol: "T", decimals: 0 });
  assert.deepEqual(requests, [{ version: 2, kind: "lookup", scope: query.scope, addresses }]);
  source.rows[1].capabilities = { status: "unavailable", deploymentId: "base", reason: "route-unavailable" };
  assert.equal((await read()).kind, "error");
  source.rows.pop();
  assert.equal((await read()).kind, "error");
});

test("revision checks patch only watched metrics and offer reordered rankings without moving rows", async () => {
  const { client, requests, source } = fixture(110);
  for (const item of source.rows) item.metadata.creator = some({ address: row(11).identity.address, role: "creator" });
  const updates: { dataRevision: string; rows: AssetRow[] }[] = [];
  const store = createAssetStore(assetDestinationQuery(query.scope, "trending"), { async read(input, signal) {
    const result = await client.read(input, signal);
    if (result.kind === "ok" && result.value.kind === "check") updates.push(result.value);
    return result;
  } });
  store.activate(); await settle();
  const original = page(store.getSnapshot()).rows.map(item => item.identity.address);
  for (const item of source.rows) item.holders = { status: "unavailable", reason: "not-reported" };
  source.rows[109].metadata.image = some("https://example.org/asset.png");
  source.rows[108].metadata.image = some("https://example.org/other.png");
  source.rows[108].metadata.creator = some({ address: row(99).identity.address, role: "creator" });
  source.dataRevision = "metrics-change";
  store.check(); await settle();
  assert.deepEqual(page(store.getSnapshot()).rows[0].holders, { status: "unavailable", reason: "not-reported" });
  assert.deepEqual(store.getSnapshot().pages[1].rows[0].holders, missing);
  assert.deepEqual(page(store.getSnapshot()).rows[0].metadata.image, source.rows[109].metadata.image);
  assert.deepEqual(page(store.getSnapshot()).rows[1].metadata.image, none());
  assert.equal(store.getSnapshot().refreshAvailable, false);
  store.getSnapshot().next(); await settle();
  assert.deepEqual(page(store.getSnapshot()).rows[0].holders, { status: "unavailable", reason: "not-reported" });
  store.getSnapshot().previous(); await settle();
  const watch = requests.filter(r => r.kind === "check");
  assert.equal(watch.length, 3);
  assert.equal(watch[1].addresses.length, 50);
  assert.equal(watch[1].dataRevision, "revision");
  assert.equal(watch[2].dataRevision, updates[0].dataRevision);
  assert.notEqual(watch[2].dataRevision, watch[1].dataRevision);
  assert.deepEqual(updates.map(update => update.rows.length), [50, 50, 0]);
  store.getSnapshot().onLeadingRow(original[3], 7);
  source.clankerRanking = source.clankerRanking?.filter(token => token !== original[3]).reverse();
  source.dataRevision = "new-order";
  store.check(); await settle();
  assert.equal(store.getSnapshot().refreshAvailable, true);
  assert.deepEqual(page(store.getSnapshot()).rows.map(item => item.identity.address), original);
  store.getSnapshot().refresh(); await settle();
  assert.equal(store.getSnapshot().refreshAvailable, false);
  assert.deepEqual(store.getSnapshot().anchor, some({ address: original[4], offsetPx: 7 }));
  assert.equal(page(store.getSnapshot()).index, 2);
  store.pause();
});
test("untrusted continuations cannot repeat an earlier cursor or a retained identity", async () => {
  for (const problem of ["cursor", "row"]) {
    const { client } = fixture();
    const store = createAssetStore(query, { async read(input, signal) {
      const result = await client.read(input, signal);
      if (result.kind === "ok" && result.value.kind === "continue") {
        const current = metadata(store.getSnapshot());
        if (problem === "cursor") result.value.snapshot.nextCursor = some(page(store.getSnapshot()).cursor);
        else result.value.snapshot.pages[0].rows[0] = page(store.getSnapshot()).rows[0];
        assert.equal(result.value.snapshot.snapshotId, current.snapshotId);
      }
      return result;
    } });
    store.activate(); await settle();
    const current = store.getSnapshot();
    assert.equal(current.pages.length, 1);
    assert.deepEqual(current.state, { status: "retained-error", error: { code: "INVALID_CONTRACT" } });
    store.pause();
  }
});
test("picker destinations derive provider trending without sending source defaults from callers", () => {
  const deployment = { chainId: 8453, contracts: { factory: `0x${"f".repeat(40)}` } };
  const result = assetPickerQuery(deployment, "trending", "MSFTc", "newest");
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value.filters, { search: "MSFTc", sources: ["clanker", "stocks"] });
  assert.equal(result.value.sort, "provider-trending");
  const stocks = assetPickerQuery(deployment, "stocks", "", result.value.sort);
  assert.equal(stocks.kind, "ok");
  assert.deepEqual(stocks.value.filters.sources, ["stocks"]);
  assert.equal(stocks.value.sort, "name");
  for (const tab of ["all", "clanker", "fusion", "stocks", "trending"] as const) {
    const picker = assetPickerQuery(deployment, tab);
    assert.equal(picker.kind, "ok");
    assert.equal(picker.value.sort, tab === "stocks" ? "name" : tab === "trending" ? "provider-trending" : "newest");
    assert.equal(picker.value.sort, assetDestinationQuery(query.scope, tab).sort);
  }
  const all = assetPickerQuery(deployment, "all");
  assert.equal(all.kind, "ok");
  assert.deepEqual(all.value.filters.sources, ["fusion", "clanker", "stocks"]);
});
test("query scope preserves canonical chain while candidate selection preserves fork and retained metadata", () => {
  const factory = `0x${"A".repeat(40)}`;
  const queryResult = assetViewQuery({ deployment: { chainId: 31337, contracts: { factory } }, view: "discover" }); assert.ok(queryResult.kind === "ok");
  assert.equal(queryResult.value.scope.chainId, 8453); assert.equal(queryResult.value.scope.deploymentId, factory.toLowerCase());
  assert.deepEqual(queryResult.value.filters.sources, ["fusion"]);
  const asset = row(1); asset.execution = { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "fork", forkBlock: { number: "1", hash: `0x${"a".repeat(64)}` } };
  asset.pairType = "ETH";
  assert.equal(assetRowToCandidate(asset).trending?.pair, asset.metadata.symbol + "/ETH");
  const candidate = assetRowToCandidate(asset); assert.equal(candidate.chainId, 31337); assert.equal(candidate.change, undefined); assert.equal(candidate.capability?.inKind, "unknown");
  const selected = { ...candidate, fusionRegistration: { vault: candidate.address }, logoURI: "https://example.com/selected.png" };
  const registry = assetCandidateRegistry([asset], { [candidate.address]: selected, other: selected });
  assert.deepEqual(registry[candidate.address]?.fusionRegistration, selected.fusionRegistration); assert.equal(registry.other, selected);
  const other = row(2).identity.address;
  const picks = [{ asset: other, weight: "25" }, { asset: candidate.address, weight: "75" }];
  const restored = restoreLaunchDraft({ form: { picks }, selectedAssets: {
    [other]: { address: other, symbol: "OLD", sources: ["bankr"], capability: { inKind: "available" } },
    [candidate.address]: { ...selected, symbol: "SAVED" },
  } });
  assert.deepEqual(restored?.form.picks, picks);
  assert.equal(restored?.selectedAssets?.[other].symbol, other);
  assert.equal(restored?.selectedAssets?.[other].capability, undefined);
  assert.equal(restored?.selectedAssets?.[candidate.address].symbol, "SAVED");
  const resolved = assetCandidateRegistry([asset], restored?.selectedAssets ?? {});
  assert.equal(resolved[candidate.address].symbol, asset.metadata.symbol);
  assert.equal(resolved[other].address, other);
});

test("infinite edges replay evicted rows and expose absolute row geometry", async () => {
  const { client } = fixture(1_501);
  const store = createAssetStore(query, client);
  store.activate(); await settle();
  for (let i = 0; i < 25; i++) { store.getSnapshot().next(); await settle(); }
  const before = store.getSnapshot();
  assert.ok(before.startRow > 0);
  assert.equal(before.startRow, before.pages[0].index * 50);
  assert.equal(before.canLoadPrevious, true);
  before.onLeadingRow(before.pages[0].rows[0].identity.address, -17);
  const anchor = store.getSnapshot().anchor;
  before.loadPrevious(); await settle();
  assert.deepEqual(store.getSnapshot().anchor, anchor);
  assert.equal(store.getSnapshot().startRow, before.startRow - 50);
  assert.equal(store.getSnapshot().pages.length, 20);
  assert.equal(store.getSnapshot().anchor.kind, "some");
  store.pause();
});

test("offline and hidden catalogs stop reads and resume a pending bootstrap", async () => {
  const originals = new Map(["document", "window", "navigator"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const document = Object.assign(new EventTarget(), { hidden: false });
  const window = new EventTarget();
  const navigator = { onLine: false };
  Object.defineProperties(globalThis, {
    document: { value: document, configurable: true }, window: { value: window, configurable: true },
    navigator: { value: navigator, configurable: true },
  });
  const { client: transport, requests } = fixture();
  let pendingHydration = true;
  const client: AssetClient = { async read(request, signal) {
    const response = await transport.read(request, signal);
    if (pendingHydration && response.kind === "ok" && response.value.kind === "bootstrap") {
      pendingHydration = false;
      return ok({ ...response.value, hydration: some({ token: "pending-hydration", retryAfterMs: 20, expiresAtMs: Date.now() + 60_000 }) });
    }
    return response;
  } };
  const catalog = createAssetCatalog(query.scope, client);
  const unsubscribe = catalog.subscribe(query, () => {});
  try {
    await settle();
    assert.equal(requests.length, 0);
    navigator.onLine = true; window.dispatchEvent(new Event("online")); await settle();
    assert.equal(requests[0].kind, "bootstrap");
    const count = requests.length;
    navigator.onLine = false; window.dispatchEvent(new Event("offline"));
    catalog.check(); catalog.getSnapshot(query).refresh();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(requests.length, count);
    document.hidden = true; navigator.onLine = true; window.dispatchEvent(new Event("online"));
    catalog.check(); await settle();
    assert.equal(requests.length, count);
    document.hidden = false; document.dispatchEvent(new Event("visibilitychange")); await settle();
    assert.ok(requests.length > count);
  } finally {
    unsubscribe(); await settle();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("catalog rejects a different execution chain before publishing rows", async () => {
  const { client } = fixture();
  const catalog = createAssetCatalog(query.scope, client, 31337);
  const unsubscribe = catalog.subscribe(query, () => {});
  try {
    await settle();
    const state = catalog.getSnapshot(query);
    assert.equal(state.pages.length, 0);
    assert.deepEqual(state.state, { status: "failed", error: { code: "UNSUPPORTED_DEPLOYMENT" } });
  } finally { unsubscribe(); }
});


test("window bounds cursor history without losing the adjacent backward replay", async () => {
  const { client } = fixture(1);
  const response = await client.read({ version: 2, kind: "query", query }, new AbortController().signal);
  assert.equal(response.kind, "ok");
  assert.equal(response.value.kind, "query");
  const cursors = new Map<number, string>();
  let pages: AssetSnapshotV2["pages"] = [];
  for (let index = 0; index < 300; index++) {
    const snapshot: AssetSnapshotV2 = { ...response.value.snapshot,
      pages: [{ index, cursor: `cursor-${index}`, rows: [row(index + 1)] }],
      previousCursor: index ? some(`cursor-${index - 1}`) : none(), nextCursor: some(`cursor-${index + 1}`) };
    pages = mergeWindow(pages, snapshot, cursors, index);
    assert.ok(cursors.size <= 256);
    assert.ok(pages.length <= 20);
  }
  assert.equal(cursors.has(0), false);
  assert.equal(cursors.has(pages[0].index - 1), true);
});

function launchFixture() {
  const fixtureData = fixture(0);
  const { source } = fixtureData;
  source.sources[0].source = "fusion";
  const add = (id: number) => {
    const item = row(id);
    item.classification = "fusion-portfolio";
    item.provenance = ["fusion"];
    item.extension = { kind: "fusion", backing: missing, backingChange7d: missing };
    item.metadata.createdAtMs = some(id);
    source.rows.unshift(item);
    source.dataRevision = String(id);
    return item.identity.address;
  };
  return { ...fixtureData, add };
}

test("verified launches replace inactive newest snapshots once, preserving other searches and lookahead", async () => {
  const { source, client, add, requests } = launchFixture();
  for (let id = 1; id <= 205; id++) add(id);
  const catalog = createAssetCatalog(query.scope, client);
  const defaults = (["discover", "fusion", "all"] as const).map(name => assetDestinationQuery(query.scope, name));
  const [discover] = defaults;
  const search = { ...discover, filters: { ...discover.filters, search: "Token 20" } };
  const stop = catalog.subscribe(discover, () => {});
  await settle();
  stop();
  await settle();
  const stopSearch = catalog.subscribe(search, () => {});
  try {
    await settle();
    const searched = catalog.getSnapshot(search);
    const first = add(206), second = add(207);
    const start = requests.length;
    catalog.launch(first, "verified");
    catalog.launch(second, "verified");
    await settle();
    assert.deepEqual(requests.slice(start), [{ version: 2, kind: "query", query: discover }]);
    const warmed = catalog.getSnapshot(discover);
    assert.equal(warmed.pages.length, 3);
    assert.equal(page(warmed).rows[0].identity.address, second);
    assert.equal(catalog.getSnapshot(search), searched);
    for (const destination of defaults) {
      const before = requests.length;
      const release = catalog.subscribe(destination, () => {});
      try {
        await settle();
        const data = catalog.getSnapshot(destination);
        assert.equal(requests[before].kind, destination === discover ? "continue" : "query");
        assert.equal(data.pages.length, 4);
        assert.equal(page(data).rows.length, 50);
        assert.deepEqual(page(data).rows.slice(0, 2).map(item => item.identity.address), [second, first]);
        assert.equal(data.pages.flatMap(p => p.rows).filter(item => item.identity.address === first).length, 1);
        assert.equal(data.refreshAvailable, false);
        if (destination === discover) assert.deepEqual(data.ticker[0], source.rows[0]);
      } finally { release(); }
    }
  } finally { stopSearch(); }
});

test("with no readers a verified launch warms only default Markets and preserves a cached search", async () => {
  const { client, add, requests } = launchFixture();
  for (let id = 1; id <= 106; id++) add(id);
  const discover = assetDestinationQuery(query.scope, "discover");
  const search = { ...discover, filters: { ...discover.filters, search: "Token 10" } };
  const catalog = createAssetCatalog(query.scope, client);
  const stop = catalog.subscribe(search, () => {});
  await settle();
  stop();
  await settle();
  const searched = catalog.getSnapshot(search);
  const before = requests.length;
  const share = add(107);
  catalog.launch(share, "verified");
  await settle();
  assert.equal(catalog.getSnapshot(search), searched);
  assert.equal(page(catalog.getSnapshot(discover)).rows[0].identity.address, share);
  const release = catalog.subscribe(discover, () => {});
  try {
    await settle();
    assert.deepEqual(requests.slice(before), [{ version: 2, kind: "query", query: discover }]);
    assert.equal(catalog.getSnapshot(discover).pages.length, 3);
  } finally { release(); }
});

test("returning to Markets adopts the pending launch query beyond its idle timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add, requests } = launchFixture();
  const discover = assetDestinationQuery(query.scope, "discover");
  const gate = Promise.withResolvers<void>();
  const catalog = createAssetCatalog(query.scope, { async read(input, signal) {
    const reply = await client.read(input, signal);
    if (input.kind === "query") await gate.promise;
    return reply;
  } });
  add(1);
  const stop = catalog.subscribe(discover, () => {});
  await settle();
  stop();
  const before = requests.length;
  const share = add(2);
  catalog.launch(share, "verified");
  await settle();
  assert.deepEqual(requests.slice(before).map(r => r.kind), ["query"]);
  const release = catalog.subscribe(discover, () => {});
  try {
    assert.equal(catalog.getSnapshot(discover).state.status, "refreshing");
    t.mock.timers.tick(16_000);
    gate.resolve();
    await settle();
    assert.deepEqual(requests.slice(before).map(r => r.kind), ["query"]);
    assert.equal(page(catalog.getSnapshot(discover)).rows[0].identity.address, share);
  } finally { gate.resolve(); release(); }
});

test("an inactive launch miss keeps the accepted snapshot and waits for activation to retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add, requests } = launchFixture();
  const discover = assetDestinationQuery(query.scope, "discover");
  const catalog = createAssetCatalog(query.scope, client);
  add(1);
  const stop = catalog.subscribe(discover, () => {});
  await settle();
  stop();
  const previous = catalog.getSnapshot(discover);
  const before = requests.length;
  catalog.launch(row(2).identity.address, "verified");
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(requests.slice(before).map(r => r.kind), ["query"]);
  assert.equal(catalog.getSnapshot(discover), previous);
  const share = add(2);
  const release = catalog.subscribe(discover, () => {});
  try {
    await settle();
    assert.deepEqual(requests.slice(before).map(r => r.kind), ["query", "query"]);
    assert.equal(page(catalog.getSnapshot(discover)).rows[0].identity.address, share);
  } finally { release(); }
});

test("timeout and reorg both discard late inactive launch replies without background retries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add, requests } = launchFixture();
  const discover = assetDestinationQuery(query.scope, "discover");
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const catalog = createAssetCatalog(query.scope, { async read(input, signal) {
    signals.push(signal);
    const reply = await client.read(input, signal);
    await gate.promise;
    return reply;
  } });
  catalog.launch(add(1), "verified");
  await settle();
  t.mock.timers.tick(15_000);
  assert.equal(signals[0].aborted, true);
  const orphan = add(2);
  catalog.launch(orphan, "verified");
  await settle();
  catalog.launch(orphan, "reorged");
  assert.equal(signals[1].aborted, true);
  gate.resolve();
  await settle();
  assert.deepEqual(requests.map(r => r.kind), ["query", "query"]);
  assert.equal(catalog.getSnapshot(discover).snapshot.kind, "none");
});

test("a lagging launch retries without synthesizing a row, then a reorg rejects stale membership", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { source, client, add, requests } = launchFixture();
  const previous = add(1);
  const catalog = createAssetCatalog(query.scope, client);
  const discover = assetDestinationQuery(query.scope, "discover");
  const release = catalog.subscribe(discover, () => {});
  try {
    await settle();
    const share = row(2).identity.address;
    catalog.launch(share, "verified");
    await settle();
    assert.deepEqual(page(catalog.getSnapshot(discover)).rows.map(item => item.identity.address), [previous]);
    add(2);
    t.mock.timers.tick(1_000);
    await settle();
    assert.equal(page(catalog.getSnapshot(discover)).rows[0].identity.address, share);
    catalog.launch(share, "reorged");
    await settle();
    assert.equal(catalog.getSnapshot(discover).pages.length, 0);
    source.rows.shift();
    source.dataRevision = "reorg";
    t.mock.timers.tick(1_000);
    await settle();
    assert.deepEqual(page(catalog.getSnapshot(discover)).rows.map(item => item.identity.address), [previous]);
    const count = requests.length;
    t.mock.timers.tick(6_000);
    await settle();
    assert.equal(requests.length, count);
  } finally { release(); }
});

async function exhaustLaunchRetries(t: TestContext) {
  await settle();
  for (const delay of [1_000, 4_500, 5_500]) {
    t.mock.timers.tick(delay);
    await settle();
  }
}

test("exhausted launch retries leave the retained window pageable and a late listing recovers on check", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add, requests } = launchFixture();
  for (let i = 1; i <= 260; i++) add(i);
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), client);
  store.activate();
  try {
    await settle();
    const original = store.getSnapshot().pages;
    const before = requests.length;
    const share = row(261).identity.address;
    store.launch(share, "verified");
    await exhaustLaunchRetries(t);
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(requests.slice(before).map(r => r.kind), ["query", "query", "query", "query"]);
    assert.deepEqual(store.getSnapshot().state, { status: "retained-error", error: { code: "STALE_CURSOR" } });
    assert.equal(store.getSnapshot().pages, original);
    store.getSnapshot().loadNext();
    await settle();
    assert.equal(store.getSnapshot().pages.length, 5);
    store.check(); await settle();
    assert.equal(requests.at(-1)?.kind, "check");
    add(261);
    store.check(); await settle();
    assert.equal(store.getSnapshot().state.status, "ready");
    assert.equal(page(store.getSnapshot()).rows[0].identity.address, share);
    assert.equal(store.getSnapshot().pages.length, 4);
    const recovered = requests.length;
    store.getSnapshot().refresh(); await settle();
    assert.equal(requests[recovered].kind, "refresh");
  } finally { store.pause(); }
});

test("a missing first launch cannot block the next verified launch after the retry budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add } = launchFixture();
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), client);
  store.launch(row(1).identity.address, "verified");
  store.activate();
  try {
    await exhaustLaunchRetries(t);
    assert.deepEqual(store.getSnapshot().state, { status: "failed", error: { code: "STALE_CURSOR" } });
    assert.equal(store.getSnapshot().page.kind, "none");
    const second = add(2);
    store.launch(second, "verified"); await settle();
    assert.equal(store.getSnapshot().state.status, "ready");
    assert.deepEqual(page(store.getSnapshot()).rows.map(item => item.identity.address), [second]);
  } finally { store.pause(); }
});

test("a failed continuation after launch retries still requires explicit refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, add, requests } = launchFixture();
  for (let i = 1; i <= 205; i++) add(i);
  let rejectPage = false;
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), { async read(input, signal) {
    if (rejectPage && input.kind === "continue") return err({ code: "NETWORK_ERROR" });
    return client.read(input, signal);
  } });
  store.activate();
  try {
    await settle();
    const share = row(206).identity.address;
    store.launch(share, "verified");
    await exhaustLaunchRetries(t);
    rejectPage = true;
    store.getSnapshot().loadNext(); await settle();
    const before = requests.length;
    rejectPage = false;
    add(206);
    store.pause(); store.activate(); await settle();
    store.check(); await settle();
    assert.deepEqual(requests.slice(before).map(r => r.kind), ["check"]);
    assert.deepEqual(store.getSnapshot().state, { status: "retained-error", error: { code: "NETWORK_ERROR" } });
    store.getSnapshot().refresh(); await settle();
    assert.equal(store.getSnapshot().state.status, "ready");
    assert.equal(page(store.getSnapshot()).rows[0].identity.address, share);
  } finally { store.pause(); }
});

test("exhausting retries never allows a reorged listing through a later refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, source, add } = launchFixture();
  const original = add(1), orphan = add(2);
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), client);
  store.activate();
  try {
    await settle();
    store.launch(orphan, "reorged");
    await exhaustLaunchRetries(t);
    store.getSnapshot().refresh(); await settle();
    assert.deepEqual(store.getSnapshot().state, { status: "failed", error: { code: "STALE_CURSOR" } });
    assert.equal(store.getSnapshot().pages.length, 0);
    source.rows.shift();
    source.dataRevision = "reorg";
    store.check(); await settle();
    assert.equal(store.getSnapshot().state.status, "ready");
    assert.deepEqual(page(store.getSnapshot()).rows.map(item => item.identity.address), [original]);
  } finally { store.pause(); }
});

test("post-launch discovery verifies page zero before restoring a scrolled anchor", async () => {
  const { client, add, requests } = launchFixture();
  for (let i = 1; i <= 210; i++) add(i);
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), client);
  store.activate();
  await settle();
  const key = store.getSnapshot().pages[1].rows[49].identity.address;
  store.getSnapshot().onLeadingRow(key, -8);
  await settle();
  store.pause();
  const share = add(211);
  store.launch(share, "verified");
  const before = requests.length;
  store.warmLaunch(share);
  await settle();
  assert.equal(requests.length, before);
  assert.deepEqual(store.getSnapshot().anchor, some({ address: key, offsetPx: -8 }));
  store.activate();
  try {
    await settle();
    assert.deepEqual(requests.slice(before, before + 2).map(request => request.kind), ["query", "refresh"]);
    assert.deepEqual(store.getSnapshot().anchor, some({ address: key, offsetPx: -8 }));
    assert.equal(page(store.getSnapshot()).index, 2);
    assert.equal(store.getSnapshot().ticker[0].identity.address, share);
  } finally { store.pause(); }
});

test("a superseded launch reply cannot resurrect a reorged share", async () => {
  const { client, source, add } = launchFixture();
  const original = add(1);
  const gate = Promise.withResolvers<void>();
  let delay = false;
  const store = createAssetStore(assetDestinationQuery(query.scope, "discover"), { async read(input) {
    const result = await client.read(input, new AbortController().signal);
    if (delay) await gate.promise;
    return result;
  } });
  store.activate();
  try {
    await settle();
    delay = true;
    const share = add(2);
    store.launch(share, "verified");
    await settle();
    delay = false;
    source.rows.shift();
    source.dataRevision = "replacement";
    store.launch(share, "reorged");
    await settle();
    gate.resolve();
    await settle();
    assert.deepEqual(page(store.getSnapshot()).rows.map(item => item.identity.address), [original]);
    assert.equal(store.getSnapshot().state.status, "ready");
  } finally { gate.resolve(); store.pause(); }
});

const holding = (index: number) => row(index).identity.address;
/** The asset numbers of each lookup, in the order they were sent. */
const lookups = (requests: readonly AssetLoadRequestV2[]) => requests.map((request) => {
  assert.equal(request.kind, "lookup");
  return request.addresses.map((address) => Number.parseInt(address.slice(2), 16));
});
test("holdings are read once, in batches and most urgent first", async () => {
  const { client, requests } = fixture(30);
  const holdings = createAssetHoldings(client);
  const seen: number[] = [];
  holdings.subscribe(() => seen.push(holdings.getSnapshot().rows.size));
  holdings.want(query.scope, Array.from({ length: 12 }, (_, i) => holding(i + 1)));
  // A market opens while the first batch is on its way: its asset goes before the rest.
  holdings.want(query.scope, [holding(20), ...Array.from({ length: 12 }, (_, i) => holding(i + 1)), holding(20)]);
  await settle(); await settle();
  assert.deepEqual(lookups(requests), [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [20, 11, 12]]);
  assert.deepEqual(seen, [10, 13]);
  holdings.want(query.scope, [holding(20).toUpperCase().replace("0X", "0x"), holding(1)]);
  await settle();
  assert.equal(requests.length, 2);
  // An asset the catalog does not know is settled without a row, and is not asked for again.
  holdings.want(query.scope, [holding(99)]); await settle();
  holdings.want(query.scope, [holding(99), holding(1)]); await settle();
  assert.equal(requests.length, 3);
  assert.deepEqual([holdings.getSnapshot().settled.has(holding(99)), holdings.getSnapshot().rows.has(holding(99))], [true, false]);
});
test("a holding left out during an outage is read again when it is next wanted", async () => {
  const { client, requests, source } = fixture(5);
  const holdings = createAssetHoldings(client);
  const [healthy] = source.sources;
  source.sources = [{ ...healthy, status: "stale" }];
  holdings.want(query.scope, [holding(1), holding(9)]); await settle();
  assert.deepEqual(lookups(requests), [[1, 9]]);
  assert.ok(holdings.getSnapshot().settled.has(holding(9)));
  source.sources = [healthy];
  source.rows.push(row(9));
  holdings.want(query.scope, [holding(9), holding(1)]); await settle();
  assert.deepEqual(lookups(requests), [[1, 9], [9]]);
  assert.ok(holdings.getSnapshot().rows.has(holding(9)));
});
test("a failed read of holdings settles them, and the next request tries again", async t => {
  const lines = loggedErrors(t);
  const { client } = fixture(5);
  let answer: "refuse" | "throw" | "read" = "refuse";
  const holdings = createAssetHoldings({ async read(request, signal) {
    if (answer === "throw") throw new Error("defect");
    return answer === "refuse" ? err({ code: "NETWORK_ERROR" }) : client.read(request, signal);
  } });
  for (const next of ["throw", "read"] as const) {
    holdings.want(query.scope, [holding(1)]); await settle();
    assert.ok(holdings.getSnapshot().settled.has(holding(1)));
    assert.equal(holdings.getSnapshot().rows.size, 0);
    answer = next;
  }
  assert.deepEqual(lines, [{ event: "assets.holdings.defect", message: "defect" }]);
  holdings.want(query.scope, [holding(1)]); await settle();
  assert.ok(holdings.getSnapshot().rows.has(holding(1)));
});
test("a replaced fork drops the holdings read before, and a late answer for them", async () => {
  const { client } = fixture(5);
  const gate = Promise.withResolvers<void>();
  let wait = false;
  const holdings = createAssetHoldings({ async read(request, signal) {
    const response = await client.read(request, signal);
    if (wait) await gate.promise;
    return response;
  } });
  holdings.want(query.scope, [holding(1)]); await settle();
  assert.equal(holdings.getSnapshot().rows.size, 1);
  wait = true;
  holdings.want(query.scope, [holding(2)]); await settle();
  holdings.reset();
  gate.resolve(); await settle();
  assert.deepEqual([holdings.getSnapshot().rows.size, holdings.getSnapshot().settled.size], [0, 0]);
  holdings.want(query.scope, [holding(1)]); await settle();
  assert.equal(holdings.getSnapshot().rows.size, 1);
});
