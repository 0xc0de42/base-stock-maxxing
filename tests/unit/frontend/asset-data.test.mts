import assert from "node:assert/strict";
import test from "node:test";
import { none, ok, some, err, type AssetLoadQuery, type AssetRow, type AssetLoadResponse, type Result } from "@fusion/catalog-contracts";
import { createAssetLoadService } from "../../../backend/src/assets/load.js";
import { createAssetClient, type AssetClient, type AssetClientError } from "../../../frontend/src/fusion/assets/client.js";
import { createAssetStore } from "../../../frontend/src/fusion/assets/store.js";
import { assetViewQuery, assetRowToCandidate, assetCandidateRegistry } from "../../../frontend/src/fusion/assets/views.js";
const query: AssetLoadQuery = { view: "picker", scope: { chainId: 8453, deploymentId: "base" }, filters: { search: "", sources: ["clanker"] }, sort: "interleaved-discovery" };
const missing = { status: "unavailable", reason: "integration-missing" } as const;
function row(index: number): AssetRow {
  return { identity: { chainId: 8453, address: `0x${index.toString(16).padStart(40, "0")}` }, execution: { kind: "source-chain" }, classification: "token",
    metadata: { name: `Token ${index}`, symbol: "T", image: none(), creator: none(), createdAtMs: none() }, provenance: ["clanker"], valuation: { primary: missing, alternatives: [] },
    returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing }, supplyValue: missing, volume24h: missing, holders: missing,
    capabilities: { status: "unverified", deploymentId: "base" }, extension: { kind: "none" } };
}
function fixture(count = 350) {
  const rows = Array.from({ length: count }, (_, i) => row(i + 1));
  const load = createAssetLoadService(async () => ok({ rows, sources: [{ source: "clanker", status: "healthy", reason: none(), fetchedAtMs: some(10), enumeration: "complete", refresh: "idle" }], dataRevision: "revision", createdAtMs: 10, execution: { kind: "source-chain" } }));
  const requests: unknown[] = [];
  const client = createAssetClient(async (url, init) => { assert.equal(url, "/api/v1/load"); assert.equal(init?.method, "POST"); const request: unknown = JSON.parse(String(init?.body)); requests.push(request); const response = await load(request); return Response.json(response.body, { status: response.status }); });
  return { client, requests };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
test("asset client validates malformed responses, rejected queries, cancellation and source outage", async () => {
  const signal = new AbortController().signal;
  const invalid = createAssetClient(async () => Response.json({ rows: [] }));
  assert.deepEqual(await invalid.read({ kind: "initial", query }, signal), err({ code: "INVALID_CONTRACT" }));
  const outage = createAssetClient(async () => { throw new Error("offline"); });
  assert.deepEqual(await outage.read({ kind: "initial", query }, signal), err({ code: "NETWORK_ERROR" }));
  const aborted = new AbortController(); aborted.abort();
  assert.deepEqual(await outage.read({ kind: "initial", query }, aborted.signal), err({ code: "CANCELLED" }));
  const stale = createAssetClient(async () => Response.json({ code: "STALE_CURSOR" }, { status: 409 }));
  assert.deepEqual(await stale.read({ kind: "continue", snapshotId: "old", cursor: "old" }, signal), err({ code: "STALE_CURSOR" }));
  assert.deepEqual(await invalid.read({ kind: "initial", query: { ...query, filters: { search: "", sources: [] } } }, signal), err({ code: "INVALID_QUERY" }));
  const unavailable = { code: "ASSETS_UNAVAILABLE", sources: [{ source: "clanker", status: "unavailable", reason: some("upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" }] };
  const failedSource = createAssetClient(async () => Response.json(unavailable, { status: 503 }));
  assert.deepEqual(await failedSource.read({ kind: "initial", query }, signal), err(unavailable));
});
test("asset buffer advances immediately, retains at most 150 rows and replays evicted original pages", async () => {
  const { client, requests } = fixture(); const store = createAssetStore(client);
  store.setQuery(query); await settle();
  const initial = store.getSnapshot().pages;
  assert.equal(initial.length, 3);
  for (let i = 1; i <= 5; i++) { store.getSnapshot().next(); const visible = store.getSnapshot().page; assert.equal(visible.kind === "some" && visible.value.index, i); await settle(); assert.ok(store.getSnapshot().pages.flatMap(p => p.rows).length <= 150); }
  for (let i = 4; i >= 1; i--) { store.getSnapshot().previous(); await settle(); const page = store.getSnapshot().page; assert.equal(page.kind === "some" && page.value.index, i); }
  const page = store.getSnapshot().page; assert.ok(page.kind === "some"); assert.deepEqual(page.value, initial[1]);
  store.getSnapshot().next(); await settle(); const third = store.getSnapshot().page; assert.ok(third.kind === "some"); assert.deepEqual(third.value, initial[2]);
  assert.ok(requests.length > 7); store.dispose();
});
test("asset store ignores superseded queries even when transport ignores abort", async () => {
  const { client } = fixture(1);
  const first = await client.read({ kind: "initial", query }, new AbortController().signal); assert.ok(first.kind === "ok");
  const pending: Array<{ signal: AbortSignal; resolve(value: Result<AssetLoadResponse, AssetClientError>): void }> = [];
  const store = createAssetStore({ read: (_request, signal) => new Promise(resolve => pending.push({ signal, resolve })) });
  store.setQuery(query); store.setQuery({ ...query, filters: { ...query.filters, search: "new" } });
  assert.equal(pending[0]?.signal.aborted, true);
  pending[1]?.resolve(ok({ ...first.value, query: { ...query, filters: { ...query.filters, search: "new" } }, snapshotId: "new" })); await settle();
  pending[0]?.resolve(first); await settle();
  const current = store.getSnapshot().snapshot; assert.ok(current.kind === "some"); assert.equal(current.value.snapshotId, "new"); store.dispose();
});
test("failed refresh retains rows; stale continuation requires explicit refresh without a retry loop", async () => {
  const { client } = fixture(); let failed = false;
  const adapter: AssetClient = { read(request, signal) { return failed ? Promise.resolve(err({ code: request.kind === "continue" ? "STALE_CURSOR" : "NETWORK_ERROR" })) : client.read(request, signal); } };
  const store = createAssetStore(adapter); store.setQuery(query); await settle(); const original = store.getSnapshot().pages;
  failed = true; store.getSnapshot().refresh(); await settle(); assert.equal(store.getSnapshot().state.status, "retained-error"); assert.deepEqual(store.getSnapshot().pages, original);
  failed = false; store.getSnapshot().refresh(); await settle(); failed = true; store.getSnapshot().next(); await settle();
  const state = store.getSnapshot().state; assert.ok(state.status === "retained-error"); assert.equal(state.error.code, "STALE_CURSOR");
  assert.equal(store.getSnapshot().page.kind, "some"); store.dispose();
});
test("concurrent navigation never overlaps replenishment and refresh cancels old continuation", async () => {
  const { client } = fixture(); let continuation: (() => void) | undefined; let count = 0; let oldSignal: AbortSignal | undefined;
  const adapter: AssetClient = { async read(request, signal) { if (request.kind === "continue") { count++; oldSignal = signal; await new Promise<void>(resolve => { continuation = resolve; }); } return client.read(request, signal); } };
  const store = createAssetStore(adapter); store.setQuery(query); await settle();
  store.getSnapshot().next(); store.getSnapshot().next(); store.getSnapshot().next(); assert.equal(count, 1);
  store.getSnapshot().refresh(); assert.equal(oldSignal?.aborted, true); continuation?.(); await settle();
  const page = store.getSnapshot().page; assert.ok(page.kind === "some"); assert.equal(page.value.index, 0); store.dispose();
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
});
