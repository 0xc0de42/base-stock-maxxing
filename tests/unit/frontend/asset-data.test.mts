import assert from "node:assert/strict";
import test from "node:test";
import {
  assetDestinationQuery, decodeAssetLoadRequestV2, none, ok, some, err, type AssetLoadQuery,
  type AssetLoadRequestV2, type AssetRow, type AssetSnapshotV2,
} from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import type { AssetCollection } from "../../../backend/src/assets/collection.js";
import { createAssetClient, type AssetClient } from "../../../frontend/src/fusion/assets/client.js";
import { createAssetStore, type AssetDataValue } from "../../../frontend/src/fusion/assets/store.js";
import { createAssetCatalog } from "../../../frontend/src/fusion/assets/catalog.js";
import { assetPickerQuery, assetPickerSources, assetViewQuery, assetRowToCandidate, assetCandidateRegistry } from "../../../frontend/src/fusion/assets/views.js";
import { restoreLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.js";
import { mergeWindow } from "../../../frontend/src/fusion/assets/window.js";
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
  const create = () => createAssetLoadServiceV2(async () => ok(source));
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
  const delayed = createAssetLoadServiceV2(async (_scope, sources) => {
    if (sources?.includes("clanker")) await blocked;
    return ok(source);
  }, Date.now, { readinessMs: 1, deadlineMs: 5_000 });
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
  assert.deepEqual(assetPickerSources("trending"), result.value.filters.sources);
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
  assert.deepEqual(assetPickerSources("all"), ["fusion", "clanker", "stocks"]);
});
test("query scope preserves canonical chain while candidate selection preserves fork and retained metadata", () => {
  const factory = `0x${"A".repeat(40)}`;
  const queryResult = assetViewQuery({ chainId: 31337, contracts: { factory } }, "discover"); assert.ok(queryResult.kind === "ok");
  assert.equal(queryResult.value.scope.chainId, 8453); assert.equal(queryResult.value.scope.deploymentId, factory.toLowerCase());
  assert.deepEqual(queryResult.value.filters.sources, ["fusion"]);
  const asset = row(1); asset.execution = { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "fork", forkBlock: { number: "1", hash: `0x${"a".repeat(64)}` } };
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
