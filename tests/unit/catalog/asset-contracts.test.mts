import assert from "node:assert/strict";
import { test } from "node:test";
import { assetRowSchema, assetLoadResponseSchema, decodeAssetRow, decodeAssetLoadRequest, none, type AssetRow, type AssetLoadResponse } from "@fusion/catalog-contracts";

const unavailable = { status: "unavailable", reason: "integration-missing" } as const;
const block = { number: "10", hash: `0x${"1".repeat(64)}` };
const context = { source: "clanker", fetchedAtMs: 100, measuredAtMs: none(), block: none(), derivation: { kind: "reported" } } as const;
const token: AssetRow = {
  identity: { chainId: 8453, address: `0x${"1".repeat(40)}` }, execution: { kind: "source-chain" }, classification: "token",
  metadata: { name: "Token", symbol: "T", image: none(), creator: none(), createdAtMs: none() }, provenance: ["clanker"],
  valuation: { primary: { status: "available", value: { amount: "0", currency: "USD", basis: "market-price", valuationMethod: "provider" }, context }, alternatives: [] },
  returns: { "1h": unavailable, "4h": unavailable, "12h": unavailable, "24h": unavailable }, supplyValue: unavailable,
  volume24h: { status: "stale", value: { amount: "0", currency: "USD", interval: { startMs: 0, endMs: 86_400_000, coverage: "unknown" }, venues: ["provider-aggregate"] }, context, staleSinceMs: 100 },
  holders: { status: "inapplicable", reason: "not-a-product-metric" }, capabilities: { status: "unverified", deploymentId: "base" }, extension: { kind: "none" },
};
const fusion: AssetRow = { ...token, classification: "fusion-portfolio", provenance: ["fusion"], valuation: { primary: unavailable, alternatives: [] },
  extension: { kind: "fusion", backing: { status: "available", value: { amount: "100.000000000000000001", currency: "USDC", coverage: "partial", valuedConstituents: 1, totalConstituents: 2, block, valuationMethod: "collateral" }, context: { ...context, source: "fusion" } }, backingChange7d: { status: "unavailable", reason: "insufficient-history" } } };

test("unified row fixtures preserve every observation state and all classifications", () => {
  for (const row of [token, { ...token, classification: "stock-token", provenance: ["stocks"] }, fusion]) {
    const decoded = decodeAssetRow(JSON.parse(JSON.stringify(row)));
    assert.equal(decoded.kind, "ok");
    if (decoded.kind === "ok") assert.deepEqual(decoded.value, row);
  }
});
test("absence cannot become zero and exact amounts reject coercion", () => {
  for (const amount of [0, null, "1e10", "NaN", "-1", "01"]) {
    assert.equal(assetRowSchema.safeParse({ ...token, valuation: { ...token.valuation, primary: { status: "available", value: { amount, currency: "USD", basis: "market-price", valuationMethod: "provider" }, context } } }).success, false);
  }
  assert.equal(assetRowSchema.safeParse({ ...token, holders: { ...unavailable, value: 0 } }).success, false);
});
test("partial backing cannot yield NAV and Fusion extension cannot masquerade as a token", () => {
  assert.equal(assetRowSchema.safeParse({ ...fusion, classification: "token" }).success, false);
  assert.equal(assetRowSchema.safeParse({ ...fusion, valuation: { primary: { status: "available", value: { amount: "1", currency: "USDC", basis: "nav-per-share", valuationMethod: "collateral" }, context }, alternatives: [] } }).success, false);
});
test("returns retain qualified history and reject incompatible currencies and bases", () => {
  const value = { amount: "20", unit: "percentage-points", windowHours: 1, interval: { kind: "some", value: { startMs: 0, endMs: 1000, coverage: "partial" } }, coverage: "partial", currency: "USD", basis: "market-price", valuationMethod: "provider" };
  const withReturn = (overrides: object) => ({ ...token, returns: { ...token.returns, "1h": { status: "available", context, value: { ...value, ...overrides } } } });
  assert.equal(assetRowSchema.safeParse(withReturn({})).success, true);
  for (const overrides of [{ currency: "USDC" }, { basis: "equity-reference" }, { windowHours: 4 }, { coverage: "complete" }, { interval: none() }]) assert.equal(assetRowSchema.safeParse(withReturn(overrides)).success, false);
});
const response: AssetLoadResponse = { version: 1, query: { view: "picker", scope: { chainId: 8453, deploymentId: "base" }, filters: { search: "", sources: ["clanker"] }, sort: "interleaved-discovery" }, snapshotId: "snapshot", dataRevision: "revision", createdAtMs: 100, expiresAtMs: 200,
  policy: { pageSize: 50, bufferPages: 3 }, pages: [{ index: 0, cursor: "replay-0", rows: [token] }], nextCursor: none(), exhausted: true, total: none(), capabilities: { supportedSorts: ["interleaved-discovery"], vaultColumns: false }, sources: [{ source: "clanker", status: "healthy", reason: none(), fetchedAtMs: { kind: "some", value: 100 }, enumeration: "partial", refresh: "idle" }] };
test("load transport fixes policy and preserves replay cursors and shared revision", () => {
  assert.equal(assetLoadResponseSchema.safeParse(response).success, true);
  for (const changes of [{ policy: { pageSize: 500, bufferPages: 3 } }, { exhausted: false }, { sources: [] }, { capabilities: { supportedSorts: ["name"], vaultColumns: false } }, { pages: [{ index: 0, cursor: "", rows: [] }] }]) assert.equal(assetLoadResponseSchema.safeParse({ ...response, ...changes }).success, false);
  assert.equal(assetLoadResponseSchema.safeParse({ ...response, pages: [{ index: 0, cursor: "replay-0", rows: [{ ...token, provenance: ["bankr"] }] }] }).success, false);
  assert.equal(decodeAssetLoadRequest({ kind: "initial", query: response.query }).kind, "ok");
  assert.equal(decodeAssetLoadRequest({ kind: "continue", snapshotId: "snapshot", cursor: "replay-0" }).kind, "ok");
  assert.equal(decodeAssetLoadRequest({ kind: "initial", query: { ...response.query, pageSize: 500 } }).kind, "error");
  assert.equal(decodeAssetLoadRequest({ kind: "initial", query: { ...response.query, scope: { ...response.query.scope, execution: { kind: "fork" } } } }).kind, "error");
});
