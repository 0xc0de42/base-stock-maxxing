import assert from "node:assert/strict";
import test from "node:test";
import { buildPlan, defaultForm } from "../../../frontend/src/fusion/core.ts";
import { PREVIEW_TIME, previewSnapshot } from "../../../frontend/src/fusion/preview/fixtures.ts";
import { createPreviewRuntime, PREVIEW_REASON, PreviewReadOnlyError } from "../../../frontend/src/fusion/preview/runtime.ts";
import { h0Rows } from "../../../frontend/src/fusion/live/h0.ts";
import { PREVIEW_PORTFOLIO_SCOPE } from "../../../frontend/src/fusion/preview/markets.ts";
import { parseFusionRoute, portfolioPath } from "../../../frontend/src/fusion/shell/navigation.ts";

test("preview loads fixed populated data without fetching or exposing a wallet provider", async context => {
  const fetch = context.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected preview network request"); });
  const notices: string[] = [];
  const runtime = createPreviewRuntime(message => notices.push(message));
  const snapshot = await runtime.backend.load();
  assert.equal(snapshot.now, PREVIEW_TIME);
  assert.equal(snapshot.mode, "demo");
  assert.deepEqual(snapshot.indexes.map(index => index.symbol),
    ["GRAD7", "WHALE5", "LEAD5", "TECH3", "FROG", "STACK", "GROW"]);
  assert.ok(snapshot.indexes.every(index => index.nameKey !== undefined));
  const rows = h0Rows(snapshot.live, []);
  assert.deepEqual(rows.map(row => row.index.symbol), snapshot.indexes.map(index => index.symbol));
  assert.ok(rows.every(row => row.market !== undefined && row.metrics.basis === "deposit-nav"
    && row.metrics.navPerShareQuote.kind === "some" && row.metrics.backingQuote.kind === "some"));
  assert.ok(snapshot.live?.markets.every(market => market.metadataURI === undefined
    && market.valuation?.block.hash === snapshot.live?.block.hash));
  assert.ok(Object.keys(snapshot.assets).length > 0);
  assert.equal(snapshot.user, null);
  assert.deepEqual(await createPreviewRuntime(message => notices.push(message)).backend.load(), snapshot);
  assert.deepEqual(runtime.interaction, { kind: "readonly", reason: PREVIEW_REASON,
    portfolioScopes: [PREVIEW_PORTFOLIO_SCOPE] });
  assert.equal(runtime.wallet.available, false);
  assert.equal(runtime.wallet.isConnected, false);
  assert.equal(runtime.wallet.localWalletRpc, undefined);
  assert.equal(runtime.liveBackend, undefined);
  assert.equal(runtime.indexClient, undefined);
  assert.equal(runtime.quickBuy, undefined);
  await runtime.wallet.connect();
  assert.deepEqual(notices, [PREVIEW_REASON]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("preview detail links accept only the explicit sample portfolio scope", async () => {
  const runtime = createPreviewRuntime(() => {});
  const snapshot = await runtime.backend.load();
  const market = snapshot.live?.markets[0];
  assert.ok(market);
  const scopes = runtime.interaction?.portfolioScopes ?? [];
  const parse = (chainId: number, factory: typeof market.token.address) => {
    const url = new URL(portfolioPath(market.token.address, { chainId, factory }), "https://preview.example");
    return parseFusionRoute(url, scopes);
  };
  const factory = PREVIEW_PORTFOLIO_SCOPE.contracts.factory;
  assert.equal(parse(31337, factory).kind, "portfolio");
  assert.equal(parse(8453, factory).kind, "invalid");
  assert.equal(parse(31337, market.token.address).kind, "invalid");
  assert.equal(runtime.liveBackend, undefined);
  assert.equal(runtime.indexClient, undefined);
});

test("preview snapshots isolate caller mutations and honour an aborted load", async () => {
  const notices: string[] = [];
  const runtime = createPreviewRuntime(message => notices.push(message));
  const first = await runtime.backend.load();
  const expected = previewSnapshot();
  first.indexes.splice(0);
  for (const key of Object.keys(first.assets)) delete first.assets[key];
  first.now = 0;
  assert.deepEqual(await runtime.backend.load(), expected);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(runtime.backend.load(undefined, abort.signal), error => error instanceof DOMException && error.name === "AbortError");
  assert.deepEqual(notices, []);
});

test("preview refuses every portfolio mutation and wallet switch before executing a step", async () => {
  const notices: string[] = [];
  const runtime = createPreviewRuntime(message => notices.push(message));
  const snapshot = await runtime.backend.load();
  const index = snapshot.indexes[0];
  assert.ok(index);
  const asset = index.assets[0];
  assert.ok(asset);
  let steps = 0;
  const step = () => { steps++; };
  const form = defaultForm(snapshot);
  const plan = buildPlan(snapshot, form);
  const operations = [
    () => runtime.backend.mint(index, 1n, 1n, step),
    () => runtime.backend.redeem(index, 1n, 1n, step),
    () => runtime.backend.poolTrade(index, "buy", 1n, 1n, step),
    () => runtime.backend.claim(index, step),
    () => runtime.backend.observe(index, asset, step),
    () => runtime.backend.accumulate(index, 1n, step),
    () => runtime.backend.retire(index, 1n, step),
    () => runtime.backend.forward(index, step),
    () => runtime.backend.dispatch(index, step),
    () => runtime.backend.create(plan, form, index.token, step),
    () => runtime.backend.mineSalt(snapshot.factory, "preview", step, () => false),
    () => runtime.wallet.switchChain(),
  ];
  for (const operation of operations) await assert.rejects(operation(), PreviewReadOnlyError);
  assert.throws(() => runtime.backend.predictToken(snapshot.factory, index.token), PreviewReadOnlyError);
  assert.equal(steps, 0);
  assert.deepEqual(await runtime.backend.load(), snapshot);
  assert.deepEqual(notices, []);
});
