import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import { none, some, type Option } from "@fusion/catalog-contracts";
import { adjacentPage, basketDetail, firstPage, requestCatalogPage } from "../../../frontend/src/fusion/catalog/nestedCatalog.ts";
import { basketReview } from "../../../frontend/src/fusion/index/basketReview.ts";
import { INDEX_VAULT_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import type { IndexQuote } from "../../../frontend/src/fusion/index/types.ts";
import { createFusionReader } from "../../../backend/src/assets/fusion.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { silentLogger } from "../../helpers/log.mts";
import { catalogPage } from "../../../backend/src/assets/nestedCatalog.ts";
import { strategyFixture } from "../catalog/fixtures/strategy.mts";

function present<T>(option: Option<T>) {
  assert.equal(option.kind, "some");
  return option.value;
}
const factory = "0x1111111111111111111111111111111111111111";
const address = "0x2222222222222222222222222222222222222222";
const block = { number: 1, hash: "0x" + "11".repeat(32), timestamp: 1 };
const signal = new AbortController().signal;

test("token tab, changed weight, search and fork cannot reuse basket results", async () => {
  assert.deepEqual(firstPage({ kind: "tokens" }), none());
  const query = { kind: "picker", execution: { kind: "source-chain" }, factory, draftKey: "launch",
    picks: [{ address, weight: "10" }], search: "MUI", limit: 10 } as const;
  const page = present(firstPage(query));
  const body = { ...page, rows: [], total: 0, coverage: "partial", platformTvlUsdc: "0",
    selected: [{ address, reason: "capacity" }], block: { number: "1", hash: block.hash } };
  const reply = async () => Response.json(body);
  const initial = await requestCatalogPage(page, signal, reply);
  assert.equal(initial.kind, "ok");
  assert.equal(initial.value.selected[0].reason, "capacity");
  assert.equal(initial.value.coverage, "partial");
  for (const change of [{ picks: [{ address, weight: "20" }] }, { search: "" }, { draftKey: "new" },
    { execution: { kind: "fork" as const, chainId: 31337, sourceChainId: 8453, instanceId: "new", forkBlock: body.block } }]) {
    const edited = present(firstPage({ ...query, ...change }));
    assert.deepEqual(await requestCatalogPage(edited, signal, reply), { kind: "error", error: { code: "STALE_DRAFT" } });
  }
  for (const [status, code] of [[409,"STALE_DRAFT"], [503,"UNAVAILABLE"], [200,"INVALID_RESPONSE"]] as const)
    assert.deepEqual(await requestCatalogPage(page, signal, async () => Response.json({}, { status })), { kind:"error", error:{ code } });
  assert.equal((await requestCatalogPage(page, AbortSignal.abort(), reply)).kind, "error");
});

test("pinned market pages and detail links retain block, deployment and partial ownership", async () => {
  const { manifest, provider, child, parent } = strategyFixture();
  const read = await createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger })(undefined, "metrics");
  assert.equal(read.kind, "ok");
  const query = { factory: manifest.contracts.factory, execution: read.value.execution, kind: "markets",
    search: "", composition: "all", limit: 1 } as const;
  const page = present(firstPage(query));
  const reply = await requestCatalogPage(page, signal, async () =>
    Response.json(catalogPage(page.request, read.value, new Map(), new Set()).body));
  assert.equal(reply.kind, "ok");
  const next = present(adjacentPage(reply.value, "next"));
  assert.equal(next.request.offset, 1);
  assert.deepEqual(next.request.block, reply.value.block);
  assert.deepEqual(adjacentPage(reply.value, "previous"), none());
  const leaf = read.value.rows.find(row => row.identity.address === child);
  assert.ok(leaf && leaf.extension.kind === "fusion" && leaf.extension.basket);
  const detail = present(basketDetail(leaf, "partial"));
  const snapshot = present(detail.snapshot);
  assert.equal(snapshot.ownership.coverage, "partial");
  assert.deepEqual(snapshot.ownership.parents[0].route, { ...detail.route, address: parent });
  assert.equal(detail.composition, "standard");
  assert.equal(detail.history.kind, "none");
  leaf.extension.basket.supply = some("0");
  assert.deepEqual(present(present(basketDetail(leaf, "partial")).snapshot).ownership.parents[0].ownershipPercent, none());
  const nested = read.value.rows.find(row => row.identity.address === parent);
  assert.ok(nested);
  const parentView = present(basketDetail(nested, "complete"));
  assert.equal(parentView.composition, "nested");
  assert.ok(present(parentView.snapshot).exposure.some(e => e.sources.some(s => s.via.kind === "some")));
});

test("review shows child fees, refund and calldata minimum, refusing incomplete settlements", () => {
  const fees = { gross: 1000n, total: 20n, protocol: 0n, creator: 20n, accumulation: 0n };
  const quote: IndexQuote = {
    kind: "deposit", fees, binding: { chainId: 31337, account: address, factory, block, deadline: 20n },
    maxUsdc: 1100n, estimatedUsdc: 1000n, shares: 50n, slippageBps: 100n, fingerprint: "review", data: "0x", to: factory,
    rows: [{ token: { name: "MUI", symbol: "MUI", decimals: 18, address }, amount: 200n, route: { kind: "index", address } }],
    settlement: { cash: 0n, children: [{ vault: address, shares: 200n, cash: 0n, rows: [], fees: { ...fees, gross: 500n, total: 10n, creator: 10n } }] },
    nestedFees: { childTotal: 10n, combinedTotal: 30n, effectiveBps: 300n },
  };
  const buy = basketReview(quote);
  assert.ok(buy.kind === "ok" && buy.value.kind === "deposit");
  assert.equal(buy.value.refundUsdc, 100n);
  assert.equal(buy.value.children[0].fees.total, 10n);
  assert.equal(buy.value.combinedUsdc, 30n);
  assert.equal(basketReview({ ...quote, settlement: { cash: 0n, children: [] } }).kind, "error");
  const sell = basketReview({ ...quote, kind: "redeem", estimatedUsdc: 980n, maxUsdc: 0n,
    data: new Interface(INDEX_VAULT_ABI).encodeFunctionData("redeemQuote", [50n, 970n, 20n]),
    nestedFees: { childTotal: 10n, combinedTotal: 30n, effectiveBps: 297n } });
  assert.ok(sell.kind === "ok" && sell.value.kind === "redeem");
  assert.equal(sell.value.minimumUsdc, 970n);
  assert.equal(sell.value.netUsdc, 980n);
});

test("quoted draft combines proportional child cash and overlapping tokens at the same block", async () => {
  const { draftExposure } = await import("../../../frontend/src/fusion/index/draftExposure.ts");
  const { manifest, provider, child } = strategyFixture();
  const read = await createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger })(undefined, "metrics");
  assert.equal(read.kind, "ok");
  const execution = read.value.execution;
  const query = present(firstPage({ kind: "markets", factory: manifest.contracts.factory, execution, search: child,
    composition: "all", limit: 1 }));
  const result = await requestCatalogPage(query, signal, async () =>
    Response.json(catalogPage(query.request, read.value, new Map(), new Set()).body));
  assert.equal(result.kind, "ok");
  const page = result.value;
  const ext = page.rows[0].extension;
  assert.ok(ext.kind === "fusion" && ext.basket);
  ext.basket.supply = some("100");
  ext.basket.executionLegs = 1;
  ext.basket.holdings = [
    { kind: "token", address, quantity: some("200"), valueUsdc: some("200"), currentPercent: some("80"), targetBps: none() },
    { kind: "cash", address: factory, quantity: some("50000000"), valueUsdc: some("50"), currentPercent: some("20"), targetBps: none() },
  ];
  const token = { name: "stock", symbol: "A", decimals: 18, address } as const;
  const quote: IndexQuote = { kind: "create", fingerprint: "draft", data: "0x", to: manifest.contracts.factory,
    binding: { chainId: 31337, factory: manifest.contracts.factory, account: address, deadline: 30n,
      block: { ...block, number: Number(page.block.number), hash: page.block.hash } },
    rows: [{ token, amount: 100n, route: { kind: "v3", tokens: [], fees: [] } },
      { token: { ...token, address: child }, amount: 30n, route: { kind: "index", address: child } }],
    shares: 10n, estimatedUsdc: 1n, maxUsdc: 2n };
  const draft = draftExposure(quote, execution, [page]);
  assert.equal(draft.kind, "ok");
  assert.equal(draft.value.subtotalUsdc, "175.0");
  assert.deepEqual(draft.value.exposure.map(e => e.valueUsdc), [some("160.0"), some("15.0")]);
  assert.deepEqual(draft.value.holdings.map(h => h.valueUsdc), [some("100.0"), some("75.0")]);
  assert.deepEqual(draftExposure(quote, execution, [{ ...page, block: { ...page.block, number: "0" } }]),
    { kind: "error", error: { code: "STALE_SNAPSHOT" } });
  ext.basket.supply = none();
  const partial = draftExposure(quote, execution, [page]);
  assert.equal(partial.kind, "ok");
  assert.equal(partial.value.coverage, "partial");
  assert.deepEqual(partial.value.exposure[0].currentPercent, none());
});
