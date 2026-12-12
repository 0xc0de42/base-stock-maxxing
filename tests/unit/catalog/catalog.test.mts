import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogFixtures, populatedRow } from "@fusion/catalog-contracts/fixtures";
import { catalogSettledState, decodeCatalogResponse, decodeCatalogSnapshot, decodeCatalogStreamMessage,
  decode, rawAmountSchema, catalogRowSchema, catalogQuerySchema, optionSchema, sourceSchema,
  assertNever, type CatalogReadState } from "@fusion/catalog-contracts";

const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("all HTTP outcome fixtures validate and retain their exact JSON representation", () => {
  for (const fixture of Object.values(catalogFixtures)) {
    const result = decodeCatalogResponse(roundTrip(fixture));
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.deepEqual(result.value, fixture);
  }
});
test("zero price and full uint256 supply round trip without loss", () => {
  const result = decode(catalogRowSchema, roundTrip(populatedRow));
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.equal(result.value.price.status, "available");
  if (result.value.price.status === "available") assert.equal(result.value.price.value.amount, 0);
  assert.equal(result.value.supply.status, "available");
  if (result.value.supply.status === "available") assert.equal(result.value.supply.value.raw, ((1n << 256n) - 1n).toString());
});
test("malformed amounts, addresses, discriminators and missing metrics return typed failures", () => {
  for (const raw of ["-1", "1.5", "01", "1e18", "", "junk", "9".repeat(1000), (1n << 256n).toString(), 0]) {
    const result = decode(rawAmountSchema, { raw, decimals: 18, currency: populatedRow.identity });
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.equal(result.error.code, "INVALID_CONTRACT");
  }
  for (const input of [null, {}, { ...populatedRow, identity: { chainId: 8453, address: "0x123" } },
    { ...populatedRow, price: { status: "missing" } }, { ...populatedRow, change: undefined },
    { ...populatedRow, price: { status: "unavailable", reason: "not-reported", value: 0 } }]) {
    assert.equal(decode(catalogRowSchema, input).kind, "error");
  }
});
test("explicit observation states retain stale context and inapplicable absence", () => {
  const input = { ...populatedRow, change: { status: "inapplicable", reason: "not-a-product-metric" } };
  const result = decode(catalogRowSchema, roundTrip(input));
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.deepEqual(result.value, input);
  assert.equal(decode(optionSchema(sourceSchema), { kind: "none", value: "stocks" }).kind, "error");
});
test("source identity survives fork inspection and rejects conflicting fork or supply identities", () => {
  assert.equal(decode(catalogRowSchema, populatedRow).kind, "ok");
  assert.equal(decode(catalogRowSchema, { ...populatedRow,
    execution: { ...populatedRow.execution, sourceChainId: 1 } }).kind, "error");
  if (populatedRow.supply.status !== "available") return assert.fail("Fixture supply absent");
  assert.equal(decode(catalogRowSchema, { ...populatedRow, supply: { ...populatedRow.supply,
    value: { ...populatedRow.supply.value, currency: { ...populatedRow.identity, chainId: 1 } } } }).kind, "error");
});
test("query bounds and explicit pagination absence are validated", () => {
  const query = catalogFixtures.populated.status === 200 ? catalogFixtures.populated.body.page.query : assert.fail();
  for (const patch of [{ search: "x".repeat(201) }, { pageSize: 0 }, { pageSize: 101 },
    { sources: [] }, { sources: ["stocks", "stocks"] }, { cursor: null }, { cursor: { kind: "some", value: "" } }])
    assert.equal(decode(catalogQuerySchema, { ...query, ...patch }).kind, "error");
});
test("complete empty, partial empty, cached, and failure remain distinct picker outcomes", () => {
  const outcomes: Record<string, string> = { populated: "ready", empty: "empty", partial: "partial", partialEmpty: "partial",
    cached: "cached", failed: "CATALOG_UNAVAILABLE", singleEmpty: "empty", singleCached: "cached", singleFailed: "CATALOG_UNAVAILABLE" };
  for (const [name, fixture] of Object.entries(catalogFixtures)) {
    const result = decodeCatalogResponse(roundTrip(fixture));
    if (result.kind !== "ok") return assert.fail("Invalid fixture");
    const response = result.value;
    assert.equal(response.status === 200 ? catalogSettledState(response.body).status : response.body.code, outcomes[name]);
  }
});
test("contradictory source coverage, cache failures and status/error pairings are rejected", () => {
  if (catalogFixtures.populated.status !== 200) return assert.fail();
  const snapshot = catalogFixtures.populated.body;
  for (const patch of [{ coverage: "partial" }, { sources: [] }, { sources: [snapshot.page.sources[0]] },
    { sources: [snapshot.page.sources[0], snapshot.page.sources[0]] },
    { freshness: { status: "cached", cachedAtMs: 2, servedAtMs: 1, failures: [] } }])
    assert.equal(decodeCatalogSnapshot({ ...snapshot, page: { ...snapshot.page, ...patch } }).kind, "error");
  assert.equal(decodeCatalogResponse({ ...catalogFixtures.failed, status: 200 }).kind, "error");
  assert.equal(decodeCatalogResponse({ status: 503, body: { code: "CATALOG_UNAVAILABLE", failedSources: [] } }).kind, "error");
});
test("stream envelopes share snapshots and distinguish incompatible versions from malformed messages", () => {
  if (catalogFixtures.populated.status !== 200) return assert.fail();
  const snapshot = catalogFixtures.populated.body;
  for (const input of [{ version: 1, type: "snapshot", snapshot },
    { version: 1, type: "replace", previousRevision: "0", snapshot },
    { version: 1, type: "reset-required", streamId: snapshot.streamId, revision: "2", reason: "history-discarded" }])
    assert.equal(decodeCatalogStreamMessage(roundTrip(input)).kind, "ok");
  const incompatible = decodeCatalogStreamMessage({ version: 2, type: "snapshot", snapshot });
  assert.deepEqual(incompatible, { kind: "error", error: { code: "INCOMPATIBLE_VERSION" } });
  const invalid = decodeCatalogStreamMessage({ version: 1, type: "unknown" });
  assert.equal(invalid.kind, "error");
  if (invalid.kind === "error") assert.equal(invalid.error.code, "INVALID_CONTRACT");
});

// Compiled by the tools checker: new variants require updating every case here.
export function consumeState(state: CatalogReadState): string {
  switch (state.status) {
    case "loading": case "empty": case "ready": case "partial": case "cached":
    case "refreshing": case "failed": case "refresh-failed": return state.status;
    default: return assertNever(state);
  }
}

test("frontend boundary bundles for the browser without backend or UI dependencies", async () => {
  const { build } = await import("esbuild");
  const bundle = await build({ entryPoints: ["frontend/src/fusion/catalog/shared-contract.ts"],
    bundle: true, platform: "browser", format: "esm", write: false, metafile: true });
  assert(bundle.outputFiles[0].text.length > 0);
  for (const input of Object.keys(bundle.metafile.inputs))
    assert(!/node_modules\/(?:react|next|ethers)\//.test(input) && !input.startsWith("scripts/"), input);
});

test("reported window claims reject complete coverage, duplicate windows and foreign provenance", () => {
  const reported = { status: "available", value: { windowHours: 24, amount: 0, unit: "percentage-points", coverage: "unknown" },
    context: { source: "clanker", fetchedAtMs: 1_800_000_000_000, measuredAtMs: { kind: "none" }, block: { kind: "none" } } };
  assert.equal(decode(catalogRowSchema, { ...populatedRow, reportedChanges: [reported] }).kind, "ok");
  for (const reportedChanges of [[reported, reported],
    [{ ...reported, value: { ...reported.value, coverage: "complete" } }],
    [{ ...reported, value: { ...reported.value, coverage: "partial" } }],
    [{ ...reported, context: { ...reported.context, source: "stocks" } }]]) {
    assert.equal(decode(catalogRowSchema, { ...populatedRow, reportedChanges }).kind, "error");
  }
});
