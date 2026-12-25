import test from "node:test";
import assert from "node:assert/strict";
import type { Locator, Page, Response as BrowserResponse } from "@playwright/test";
import type { JsonRpcProvider } from "ethers";
import {
  assetDestinationQuery, decodeAssetLoadHttpResponseV2, none, ok, some,
  type AssetLoadRequestV2, type AssetLoadWireHttpResponseV2, type AssetRow, type AssetSnapshotV2,
} from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.js";
import type { AssetCollection } from "../../../backend/src/assets/collection.js";
import { parseDisplayedAmount } from "../../helpers/browser-amount.mts";
import { backingObservation, observeAssetRows } from "../../helpers/asset-observation.mts";
import { testDouble } from "../../helpers/test-double.cts";
import { silentLogger } from "../../helpers/log.mts";

test("fork amount evidence retains raw precision without accepting display overstatement", () => {
  assert.equal(parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,821.068 QACHILD", "QACHILD", 18),
    24821068039703619707907n);
  assert.throws(() => parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,821.069 QACHILD", "QACHILD", 18));
  assert.throws(() => parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,820.068 QACHILD", "QACHILD", 18));
});

test("fork amount evidence rejects mismatched units and unsupported precision", () => {
  assert.throws(() => parseDisplayedAmount("0.097501 USDC", "0.09 USDT", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.097501 USDT", "0.09 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.0975011 USDC", "0.09 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.097501 USDC", "0.0975010 USDC", "USDC", 6));
});

test("fork amount evidence rejects false zero and invalid sub-unit bounds", () => {
  assert.equal(parseDisplayedAmount("0.000002 USDC", "<0.01 USDC", "USDC", 6), 2n);
  assert.throws(() => parseDisplayedAmount("0 USDC", "<0.01 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.01 USDC", "<0.01 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.000002 USDC", "0 USDC", "USDC", 6));
});

const token = "0x0000000000000000000000000000000000000001";
const scope = { chainId: 8453, deploymentId: "0x0000000000000000000000000000000000000002" };
const query = assetDestinationQuery(scope, "discover");
const hash = (block: number) => "0x" + block.toString(16).padStart(64, "0");
const execution: AssetRow["execution"] = { kind: "fork", chainId: 31337, sourceChainId: 8453,
  instanceId: "observer-fixture", forkBlock: { number: "1", hash: hash(1) } };
const missing = { status: "unavailable", reason: "not-reported" } as const;
function marketRow(block: number, amount: string): AssetRow {
  const ref = { number: String(block), hash: hash(block) };
  return {
    identity: { chainId: 8453, address: token }, execution, classification: "fusion-portfolio",
    metadata: { name: "Observed portfolio", symbol: "OBS", creator: none(), image: none(), createdAtMs: none() },
    provenance: ["fusion"], capabilities: { status: "unverified", deploymentId: scope.deploymentId },
    valuation: { primary: missing, alternatives: [] }, supplyValue: missing, volume24h: missing, holders: missing,
    returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing },
    extension: { kind: "fusion", backingChange7d: missing, backing: { status: "available",
      value: { amount, currency: "USDC", coverage: "complete", valuedConstituents: 2, totalConstituents: 2,
        block: ref, valuationMethod: "fixture-backing" },
      context: { source: "fusion", fetchedAtMs: 1000, measuredAtMs: some(1000), block: some(ref),
        derivation: { kind: "derived", method: "fixture-backing", inputs: [token] } } } },
  };
}

/** Double browser/RPC boundaries only; the service and wire decoder remain real. */
function observationHarness() {
  let receive: ((response: BrowserResponse) => Promise<void>) | undefined;
  let titles: string[] = [], canonical = hash;
  const page = testDouble<Page>({
    on(event: string, listener: typeof receive) { assert.equal(event, "response"); receive = listener; },
    isClosed: () => false,
  });
  const visible = testDouble<Locator>({ locator: (selector: string) => {
    assert.equal(selector, "[title]:visible");
    return { evaluateAll: async () => titles };
  } });
  const rpc = testDouble<JsonRpcProvider>({ getBlock: async (block: number) => ({ hash: canonical(block) }) });
  const observed = observeAssetRows(page);
  return {
    observed,
    render(amount: string, block: number) {
      titles = [`Complete valuation of 2 constituents at block ${block} (fixture-backing). Exact value ${amount} USDC. Block ${block}.`];
    },
    replaceCanonicalHash: (next: typeof hash) => { canonical = next; },
    market: (minimum: number, timeout = 1000) => observed.market(visible, token, minimum, rpc, timeout),
    async deliver(response: AssetLoadWireHttpResponseV2) {
      assert(receive);
      await receive(testDouble<BrowserResponse>({ url: () => "http://127.0.0.1/api/v1/load",
        status: () => response.status, json: async () => structuredClone(response.body) }));
    },
  };
}

function observationFixture(delayExternal = false) {
  const initial: AssetCollection = { rows: [marketRow(100, "1")], execution, dataRevision: "initial", createdAtMs: 1000,
    clankerRanking: [], sources: assetDestinationQuery(scope, "all").filters.sources.map(source => ({
      source, status: "healthy", reason: none(), fetchedAtMs: some(1000), enumeration: "complete", refresh: "idle",
    })) };
  let current = initial, revision = 0;
  const pending = Promise.withResolvers<void>();
  const create = () => createAssetLoadServiceV2(async (_scope, sources) => {
    if (delayExternal && sources?.includes("clanker")) { await pending.promise; return ok(initial); }
    return ok(current);
  }, { logger: silentLogger, now: () => 1000, budgets: { readinessMs: 1, deadlineMs: 5000 } });
  let service = create();
  return {
    update: (rows: AssetRow[]) => { current = { ...current, rows, dataRevision: `changed-${++revision}` }; },
    release: () => pending.resolve(),
    restart: () => { service = create(); },
    async read(request: AssetLoadRequestV2, browser: ReturnType<typeof observationHarness>) {
      const response = await service(request);
      const decoded = decodeAssetLoadHttpResponseV2(response);
      assert(decoded.kind === "ok" && decoded.value.status === 200, "Fixture must deliver a valid successful v2 response");
      await browser.deliver(response);
      return decoded.value.body;
    },
  };
}
const checkRequest = (snapshot: AssetSnapshotV2, dataRevision = snapshot.dataRevision): AssetLoadRequestV2 => ({
  version: 2, kind: "check", query: snapshot.query, snapshotId: snapshot.snapshotId,
  orderRevision: snapshot.orderRevision, dataRevision, addresses: [token],
});

test("fork observation preserves rendered receipt evidence across late immutable snapshot replies", async () => {
  const fixture = observationFixture(true), browser = observationHarness();
  try {
    const initial = await fixture.read({ version: 2, kind: "bootstrap", scope }, browser);
    assert(initial.kind === "bootstrap" && initial.destinations.discover.status === "ready" && initial.hydration.kind === "some");
    const snapshot = initial.destinations.discover.snapshot;
    fixture.update([marketRow(101, "2")]);
    const changed = await fixture.read(checkRequest(snapshot), browser);
    assert(changed.kind === "check" && changed.status === "metrics");
    await fixture.read({ version: 2, kind: "continue", query, snapshotId: snapshot.snapshotId,
      cursor: snapshot.pages[0].cursor, count: 1 }, browser);
    fixture.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    const late = await fixture.read({ version: 2, kind: "hydrate", scope, token: initial.hydration.value.token }, browser);
    assert(late.kind === "hydrate" && late.sequence > changed.sequence);
    const unchanged = await fixture.read(checkRequest(snapshot, changed.dataRevision), browser);
    assert(unchanged.kind === "check" && unchanged.status === "unchanged");
    assert.deepEqual(unchanged.rows, []);
    // M2 still sees the latest delivered general row, even when Discover correctly ignores that seed.
    assert.equal(backingObservation(browser.observed.rows.get(token)!).value.block.number, "100");
    browser.render("2", 101);
    const observed = await browser.market(101);
    assert.deepEqual(observed.block, { number: 101, hash: hash(101) });
    assert.equal(backingObservation(observed.row).value.amount, "2");
    browser.replaceCanonicalHash(() => hash(999));
    await assert.rejects(browser.market(101), /Displayed backing must refer to the canonical fork block/);
  } finally { fixture.release(); }
});

test("fork observation rejects stale, removed and noncanonical Discover evidence", async () => {
  const fixture = observationFixture(), browser = observationHarness();
  const initial = await fixture.read({ version: 2, kind: "query", query }, browser);
  assert(initial.kind === "query");
  const snapshot = initial.snapshot;
  let revision = snapshot.dataRevision;
  browser.render("1", 100);
  for (const status of ["stale", "unavailable"] as const) {
    const row = marketRow(100, "1");
    assert(row.extension.kind === "fusion" && row.extension.backing.status === "available");
    row.extension.backing = status === "stale" ? { ...row.extension.backing, status, staleSinceMs: 2000 }
      : { status, reason: "upstream-failure" };
    fixture.update([row]);
    const checked = await fixture.read(checkRequest(snapshot, revision), browser);
    assert(checked.kind === "check");
    revision = checked.dataRevision;
    await fixture.read({ version: 2, kind: "continue", query, snapshotId: snapshot.snapshotId,
      cursor: snapshot.pages[0].cursor, count: 1 }, browser);
    await assert.rejects(browser.market(100, 50), /backing-unavailable/);
  }
  fixture.update([]);
  await fixture.read({ version: 2, kind: "refresh", query, anchors: [token] }, browser);
  fixture.update([marketRow(999, "9")]);
  await fixture.read({ version: 2, kind: "lookup", scope, addresses: [token] }, browser);
  await fixture.read({ version: 2, kind: "query", query: assetDestinationQuery(scope, "fusion") }, browser);
  browser.render("9", 999);
  await assert.rejects(browser.market(999, 50), /row-missing/);
  await fixture.read({ version: 2, kind: "query", query }, browser);
  browser.render("9", 1000);
  await assert.rejects(browser.market(1000, 50), error => {
    assert(error instanceof Error && error.message.includes('"stage":"behind-receipt"'));
    assert(error.message.includes('"renderedBlocks":["1000"]'), "Behind-receipt diagnostics must still show the actual rendered block");
    return true;
  });
  fixture.restart();
  await fixture.read({ version: 2, kind: "query", query }, browser);
  browser.render("9", 999);
  await assert.rejects(browser.market(999, 50), /Observed Discover deployment, execution or server epoch changed/);
});
