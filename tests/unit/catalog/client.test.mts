import assert from "node:assert/strict";
import test from "node:test";
import { catalogFixtures, populatedRow } from "@fusion/catalog-contracts/fixtures";
import { none, some, ok, err, type CatalogClient, type CatalogQuery, type CatalogSnapshot, type CatalogReadError, type Result } from "@fusion/catalog-contracts";
import { createCatalogHandler } from "../../../backend/src/catalog/service.ts";
import { createCatalogClient } from "../../../frontend/src/fusion/catalog/snapshot-client.ts";
import { createCatalogStore } from "../../../frontend/src/fusion/catalog/snapshot-store.ts";
import { catalogRowToAsset } from "../../../frontend/src/fusion/catalog/projection.ts";

const base = catalogFixtures.populated;
assert.equal(base.status, 200);
if (base.status !== 200) throw new Error("Expected fixture snapshot");
const snapshot = base.body;
const query = snapshot.page.query;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

for (const [name, fixture] of Object.entries(catalogFixtures)) {
  test(`handler/client fixture ${name} preserves typed read outcome`, async () => {
    const requestQuery = fixture.status === 200 ? fixture.body.page.query : { ...query, sources: fixture.body.code === "CATALOG_UNAVAILABLE" ? fixture.body.failedSources.map(s => s.source) : query.sources };
    const handler = createCatalogHandler(async () => fixture);
    let requests = 0;
    const client = createCatalogClient(async (input, init) => {
      requests++;
      return handler(new Request(new URL(String(input), "http://localhost"), init));
    });
    const store = createCatalogStore(client);
    store.setQuery(requestQuery);
    await tick();
    const value = store.getSnapshot();
    assert.equal(requests, 1);
    if (fixture.status === 200) {
      assert.equal(value.state.status, fixture.body.page.freshness.status === "cached" ? "cached" : fixture.body.page.coverage === "partial" ? "partial" : fixture.body.page.rows.length ? "ready" : "empty");
      assert.deepEqual(value.pages[0], fixture.body);
    } else {
      assert.equal(value.state.status, "failed");
      if (value.state.status === "failed") assert.equal(value.state.error.code, "CATALOG_UNAVAILABLE");
    }
    store.dispose();
  });
}

test("client rejects malformed, mismatched, network, invalid query and cancelled responses", async () => {
  const run = (fetcher: typeof fetch, q = query, signal = new AbortController().signal) => createCatalogClient(fetcher).read(q, signal);
  const cases: Array<[typeof fetch, string]> = [
    [async () => Response.json({}), "INVALID_CONTRACT"],
    [async () => new Response("not json"), "INVALID_CONTRACT"],
    [async () => Response.json({ ...snapshot, page: { ...snapshot.page, query: { ...query, search: "wrong" } } }), "INVALID_CONTRACT"],
    [async () => { throw new Error("secret diagnostic"); }, "NETWORK_ERROR"],
    [async () => Response.json({ code: "STALE_CURSOR" }, { status: 409 }), "STALE_CURSOR"],
    [async () => Response.json({ code: "RATE_LIMITED", retryAtMs: none() }, { status: 429 }), "RATE_LIMITED"],
  ];
  for (const [fetcher, code] of cases) { const result = await run(fetcher); assert.equal(result.kind, "error"); if (result.kind === "error") assert.equal(result.error.code, code); }
  let called = false;
  const fetcher: typeof fetch = async () => { called = true; return Response.json(snapshot); };
  assert.deepEqual(await run(fetcher, { ...query, pageSize: 0 }), err({ code: "INVALID_QUERY" }));
  assert.deepEqual(await run(fetcher, query, AbortSignal.abort()), err({ code: "CANCELLED" }));
  assert.equal(called, false);
  const reordered: CatalogQuery = { cursor: query.cursor, pageSize: query.pageSize, sort: query.sort,
    sources: [...query.sources].reverse(), search: query.search };
  assert.deepEqual(await run(fetcher, reordered), ok(snapshot), "query binding is independent of property and source order");
});

function deferredClient() {
  const calls: Array<{ query: CatalogQuery; signal: AbortSignal; resolve: (value: Result<CatalogSnapshot, CatalogReadError>) => void }> = [];
  const client: CatalogClient = { read: (query, signal) => new Promise(resolve => calls.push({ query, signal, resolve })) };
  return { calls, store: createCatalogStore(client) };
}

test("superseded query, wallet scope and disposed reads cannot overwrite current rows", async () => {
  const { calls, store } = deferredClient();
  store.setQuery(query, "wallet-a");
  store.setQuery({ ...query, search: "new" }, "wallet-a");
  store.setQuery({ ...query, search: "new" }, "wallet-b");
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.signal.aborted, true);
  assert.equal(calls[1]?.signal.aborted, true);
  calls[2]?.resolve(ok(snapshot)); await tick();
  calls[0]?.resolve(err({ code: "NETWORK_ERROR" })); calls[1]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, rows: [] } })); await tick();
  assert.equal(store.getSnapshot().rows.length, 1);
  assert.equal(store.getSnapshot().state.status, "ready");
  store.getSnapshot().refresh();
  store.dispose();
  assert.equal(calls[3]?.signal.aborted, true);
  calls[3]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, rows: [] } })); await tick();
  assert.equal(store.getSnapshot().rows.length, 1);
});

test("paging requests once, deduplicates identities, preserves partial and resets stale cursor", async () => {
  const { calls, store } = deferredClient();
  store.setQuery(query);
  const partial = catalogFixtures.partial;
  if (partial.status !== 200) throw new Error("Expected partial fixture");
  calls[0]?.resolve(ok({ ...partial.body, page: { ...partial.body.page, nextCursor: some("page-2") } })); await tick();
  store.getSnapshot().loadNextPage(); store.getSnapshot().loadNextPage();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.query.cursor, some("page-2"));
  calls[1]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, nextCursor: some("page-3"), rows: [populatedRow, { ...populatedRow, identity: { ...populatedRow.identity, chainId: 1 }, execution: { kind: "source-chain" }, supply: { status: "unavailable", reason: "not-reported" } }] } })); await tick();
  assert.equal(store.getSnapshot().rows.length, 2);
  assert.equal(store.getSnapshot().pages.length, 2);
  assert.equal(store.getSnapshot().state.status, "partial");
  store.getSnapshot().loadNextPage();
  calls[2]?.resolve(err({ code: "STALE_CURSOR" })); await tick();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3]?.query.cursor, none());
  calls[3]?.resolve(err({ code: "NETWORK_ERROR" })); await tick();
  assert.equal(store.getSnapshot().state.status, "refresh-failed");
  assert.equal(store.getSnapshot().rows.length, 2);
  store.getSnapshot().refresh();
  calls[4]?.resolve(ok(snapshot)); await tick();
  assert.equal(store.getSnapshot().pages.length, 1);
  assert.equal(store.getSnapshot().rows.length, 1);
  assert.equal(store.getSnapshot().state.status, "ready");
  // A schema-valid response may still loop its opaque continuation. Retain the
  // usable collection and surface the failure instead of appending forever.
  for (const repeated of ["page-2", "page-3"]) {
    const cycle = deferredClient();
    cycle.store.setQuery(query);
    cycle.calls[0]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, nextCursor: some("page-2") } })); await tick();
    cycle.store.getSnapshot().loadNextPage();
    cycle.calls[1]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, nextCursor: some("page-3") } })); await tick();
    cycle.store.getSnapshot().loadNextPage();
    cycle.calls[2]?.resolve(ok({ ...snapshot, page: { ...snapshot.page, nextCursor: some(repeated) } })); await tick();
    const failed = cycle.store.getSnapshot();
    assert.equal(failed.state.status, "refresh-failed");
    if (failed.state.status === "refresh-failed") assert.equal(failed.state.error.code, "INVALID_CONTRACT");
    assert.equal(failed.pages.length, 2);
    assert.equal(failed.rows.length, 1);
    failed.loadNextPage(); failed.loadNextPage();
    assert.equal(cycle.calls.length, 3, "automatic paging cannot keep retrying a malformed continuation");
    failed.refresh();
    assert.equal(cycle.calls.length, 4, "explicit refresh can recover with a new traversal");
    assert.deepEqual(cycle.calls[3]?.query.cursor, none());
    cycle.store.dispose();
  }
});

test("picker projection retains missing and zero observations without authorizing transactions", () => {
  const projected = catalogRowToAsset(populatedRow);
  assert.equal(projected.change, undefined);
  assert.equal(projected.price, undefined);
  assert.equal(projected.catalogRow.price.status, "available");
  assert.deepEqual(projected.capability, { inKind: "unknown", quote: "unknown" });
  assert.equal(projected.fusionRegistration, undefined);
  assert.equal(projected.launchVenue, undefined);
});

test("client rejects row provenance and observation sources outside the requested source set", async () => {
  const singleQuery: CatalogQuery = { ...query, sources: ["clanker"] };
  const page = { ...snapshot.page, query: singleQuery,
    sources: [{ source: "clanker", status: "complete", fetchedAtMs: 1_800_000_000_000 }] };
  for (const row of [
    { ...populatedRow, provenance: ["stocks"] },
    { ...populatedRow, provenance: ["clanker", "stocks"] },
    { ...populatedRow, supplyValueUsd: { status: "available", value: { amount: 100, unit: "USD" },
      context: { source: "stocks", fetchedAtMs: 1_800_000_000_000, measuredAtMs: none(), block: none() } } },
  ]) {
    const client = createCatalogClient(async () => Response.json({ ...snapshot, page: { ...page, rows: [row] } }));
    const result = await client.read(singleQuery, new AbortController().signal);
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.equal(result.error.code, "INVALID_CONTRACT");
  }
});

test("poll replays loaded pages atomically, retains failures and never overlaps pagination", async () => {
  const { calls, store } = deferredClient();
  const page = (name: string, cursor = none<string>()): CatalogSnapshot => ({ ...snapshot,
    page: { ...snapshot.page, nextCursor: cursor, rows: [{ ...populatedRow, name,
      identity: { ...populatedRow.identity, address: name.endsWith("2") ? `0x${"22".repeat(20)}` : populatedRow.identity.address } }] } });
  store.setQuery(query);
  calls[0]?.resolve(ok(page("old1", some("old-next")))); await tick();
  store.getSnapshot().loadNextPage();
  store.poll();
  assert.equal(calls.length, 2, "poll skips pending pagination");
  calls[1]?.resolve(ok(page("old2"))); await tick();
  store.poll(); store.poll(); store.getSnapshot().loadNextPage();
  assert.equal(calls.length, 3);
  assert.equal(store.getSnapshot().rows.length, 2);
  calls[2]?.resolve(ok(page("new1", some("new-next")))); await tick();
  assert.deepEqual(calls[3]?.query.cursor, some("new-next"));
  assert.deepEqual(store.getSnapshot().rows.map(row => row.name), ["old1", "old2"], "partial refresh remains private until the chain completes");
  calls[3]?.resolve(ok(page("new2"))); await tick();
  assert.deepEqual(store.getSnapshot().rows.map(row => row.name), ["new1", "new2"]);
  store.poll();
  calls[4]?.resolve(ok(page("failed1", some("failed-next")))); await tick();
  calls[5]?.resolve(err({ code: "NETWORK_ERROR" })); await tick();
  assert.equal(store.getSnapshot().state.status, "refresh-failed");
  assert.deepEqual(store.getSnapshot().rows.map(row => row.name), ["new1", "new2"]);
  store.poll();
  store.setQuery(query, "different-wallet");
  assert.equal(calls[6]?.signal.aborted, true);
  calls[6]?.resolve(ok(page("late1", some("late-next")))); await tick();
  assert.equal(calls.length, 8, "cancelled replay cannot continue its cursor chain");
  calls[7]?.resolve(ok(page("scope1"))); await tick();
  store.poll(); store.dispose();
  assert.equal(calls[8]?.signal.aborted, true);
  calls[8]?.resolve(ok(page("disposed1"))); await tick();
  assert.equal(store.getSnapshot().rows[0]?.name, "scope1");
});

test("poll retains degraded coverage and rejects repeated refreshed cursors", async () => {
  const { calls, store } = deferredClient();
  const first = { ...snapshot, page: { ...snapshot.page, nextCursor: some("first-next") } };
  store.setQuery(query); calls[0]?.resolve(ok(first)); await tick();
  store.getSnapshot().loadNextPage(); calls[1]?.resolve(ok(snapshot)); await tick();
  const partial = catalogFixtures.partial;
  assert.equal(partial.status, 200);
  if (partial.status !== 200) throw new Error("Expected partial fixture");
  store.poll();
  calls[2]?.resolve(ok({ ...partial.body, page: { ...partial.body.page, nextCursor: some("new-next") } })); await tick();
  calls[3]?.resolve(ok(snapshot)); await tick();
  assert.equal(store.getSnapshot().state.status, "partial", "a complete last page cannot conceal an earlier partial page");
  const before = store.getSnapshot().pages;
  store.poll();
  calls[4]?.resolve(ok(first)); await tick();
  calls[5]?.resolve(ok(first)); await tick();
  assert.equal(store.getSnapshot().state.status, "refresh-failed");
  assert.equal(store.getSnapshot().pages, before);
  store.dispose();
});
