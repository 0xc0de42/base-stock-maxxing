import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assetDestinationQuery, catalogRowSchema, none, ok, some, type CatalogRow } from "@fusion/catalog-contracts";
import { createAssetCollection } from "../../../backend/src/assets/collection.js";
import { normalizeCatalog, mergeAssets } from "../../../backend/src/assets/normalize.js";
import { readAssetView } from "../../../backend/src/assets/load.js";
import { decodeCStocks, readCStocks } from "../../../backend/src/catalog/cstocks.js";
import { COINBASE_STOCKS_URL } from "../../../backend/src/config/constants.js";
import { cStockManifestSchema, issuedAtSnapshot } from "../../../backend/src/catalog/cstockManifest.js";
import { createProviderReader } from "../../../backend/src/catalog/providers.js";
import { createCatalogService } from "../../../backend/src/catalog/service.js";
import { rowImage } from "../../../frontend/src/fusion/assetTable/cells.js";
import { backendSettings } from "../../helpers/backend-settings.mts";
import { silentLogger } from "../../helpers/log.mts";
import { listedStocks, markets, stockFixture } from "../../helpers/cstock-market.mjs";
import { selectCStocks } from "../../../backend/src/catalog/cstockPools.js";
import { fetchCStocks } from "../../../scripts/maintenance/refresh-cstocks.cts";

const manifest = cStockManifestSchema.parse(JSON.parse(readFileSync(new URL("../../../backend/src/catalog/cstocks.json", import.meta.url), "utf8")));
const apple = "0xb200000000000000000000C2e324d24d7eEcd1fb";
const nvidia = "0xb20000000000000000000078ee7ce2fE4908108C";
const scope = { deploymentId: "stocks-test", chainId: 8453 } as const;
const execution = { kind: "source-chain" } as const;

test("the embedded issuer list keeps the exact issued Base contracts and never imports trading permissions or marks", () => {
  const result = readCStocks();
  assert.equal(result.kind, "ok");
  const { rows, fetchedAtMs, next } = result.value;
  assert.equal(fetchedAtMs, Date.parse(manifest.fetchedAt));
  assert.deepEqual(next, none());
  assert.equal(rows.length, manifest.issuedCount);
  assert.deepEqual(rows.map(c => c.row.identity.address), manifest.tokens.filter(issuedAtSnapshot).map(token => token.address));
  for (const { row } of rows) {
    assert(catalogRowSchema.safeParse(row).success);
    assert.equal(row.identity.chainId, 8453);
    assert.deepEqual(row.provenance, ["stocks"]);
    assert.deepEqual(row.launchedAtMs, none());
    assert.deepEqual(row.reportedChanges, []);
    for (const metric of [row.price, row.change, row.volume, row.supply, row.supplyValueUsd])
      assert.equal(metric.status, "unavailable");
  }
  for (const [address, symbol] of [[apple, "AAPLc"], [nvidia, "NVDAc"]]) {
    const token = rows.find(c => c.row.identity.address === address)?.row;
    assert.equal(token?.symbol, symbol);
    assert.equal(token?.logoUrl.kind, "some");
    assert.equal(manifest.tokens.find(t => t.address === address)?.decimals, 8);
  }
});

test("issuer metadata wins address collisions while Clanker provenance survives", async () => {
  const result = readCStocks();
  assert.equal(result.kind, "ok");
  const stock = result.value.rows.find(c => c.row.identity.address === apple);
  assert(stock);
  const listing = { ...stock.row, name: "Other name", symbol: "OTHER", provenance: ["clanker" as const] };
  const [merged] = mergeAssets([listing, stock.row].map(row => normalizeCatalog(row, scope.deploymentId, execution)));
  assert.equal(merged.metadata.symbol, "AAPLc");
  assert.equal(merged.classification, "stock-token");
  assert.deepEqual(new Set(merged.provenance), new Set(["clanker", "stocks"]));
  const service = createCatalogService(async source => ok({ rows: [source === "clanker" ? { row: listing, launchedAtMs: none() } : stock],
    next: none(), fetchedAtMs: 1000 }));
  const response = await service({ search: "", sources: ["clanker", "stocks"], sort: "interleaved-discovery", pageSize: 50, cursor: none() });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.page.rows.map(row => row.symbol), ["AAPLc"]);
});

const sample = { address: apple, symbol: "AAPLc", name: "Apple", decimals: 8, multiplier: "1", totalSupply: "0.01" };
const single = { ...manifest, count: 1, issuedCount: 1, tokens: [sample] };

test("stock admission rejects malformed snapshots atomically and deduplicates by contract, never by ticker", () => {
  for (const patch of [{ chainId: 1 }, { issuer: "Unapproved" }, { source: "https://example.org" }, { count: 2 }, { issuedCount: 0 },
    { schemaVersion: 2 }, { fetchedAt: "yesterday" }, { tokens: [{ address: apple, isStock: true }] },
    { tokens: [sample, { ...sample, address: apple.toLowerCase() }], count: 2, issuedCount: 2 }]) {
    assert.equal(decodeCStocks({ ...single, ...patch }).kind, "error");
  }
  for (const token of [{ address: "0x" + "0".repeat(40) }, { address: "bad" }, { decimals: 256 }, { symbol: " " },
    { iconUrl: "https://metadata.coinbase.com.example.org/image" }, { multiplier: "0" }, { totalSupply: "-1" },
    { market: { priceUsd: 123 } }]) {
    assert.equal(decodeCStocks({ ...single, tokens: [{ ...sample, ...token }] }).kind, "error");
  }
  const result = decodeCStocks({ ...single, count: 2, issuedCount: 2, tokens: [sample, { ...sample, address: nvidia }] });
  assert.equal(result.kind, "ok");
  assert.equal(result.value.rows.length, 2);
});

test("When market feeds fail, Stocks keeps local search and continuation across both APIs with the original source date", async () => {
  let calls = 0, time = Date.parse(manifest.fetchedAt) + 86_400_000;
  const provider = createProviderReader(backendSettings(), silentLogger, async () => { calls++; return new Response(null, { status: 500 }); }, () => time);
  const read = createAssetCollection([{ ...scope, execution,
    fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: time }) }], provider, { logger: silentLogger, now: () => time });
  const query = assetDestinationQuery(scope, "stocks");
  const first = await readAssetView(read, query);
  assert.equal(first.kind, "ok");
  assert.equal(first.value.rows.length, manifest.issuedCount);
  assert(first.value.rows.every(row => row.classification === "stock-token" && row.capabilities.status === "unverified"));
  for (const row of first.value.rows) {
    const image = rowImage(row);
    if (row.metadata.image.kind === "none") {
      assert.deepEqual(image, none());
    } else if (image.kind === "some" && image.value.startsWith("/cstocks/")) {
      const bytes = readFileSync(new URL("../../../frontend/public" + image.value, import.meta.url));
      const hash = createHash("sha256").update(bytes).digest("hex");
      assert.equal(image.value, "/cstocks/" + hash + ".png");
      assert.equal(row.metadata.image.value, COINBASE_STOCKS_URL + "/images/" + row.metadata.symbol + ".png");
    } else assert.fail("The page shows only reviewed icon files: " + row.metadata.symbol);
  }
  assert.deepEqual(first.value.sources[0].fetchedAtMs, some(Date.parse(manifest.fetchedAt)));
  time += 31_000;
  const refreshed = await readAssetView(read, query);
  assert.equal(refreshed.kind, "ok");
  assert.equal(refreshed.value.dataRevision, first.value.dataRevision);
  for (const search of ["NvdAc", "nvidia corporation", nvidia.toLowerCase()]) {
    const result = await readAssetView(read, { ...query, filters: { ...query.filters, search } });
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.value.rows.map(row => row.identity.address), [nvidia]);
  }
  const service = createCatalogService(provider, () => time);
  const ids: string[] = [];
  let cursor = none<string>();
  do {
    const response = await service({ search: "", sources: ["stocks"], sort: "interleaved-discovery", pageSize: 50, cursor });
    assert.equal(response.status, 200);
    ids.push(...response.body.page.rows.map(row => row.identity.address));
    cursor = response.body.page.nextCursor;
    assert(ids.length <= manifest.issuedCount);
  } while (cursor.kind === "some");
  assert.equal(new Set(ids).size, manifest.issuedCount);
  assert.equal(first.value.sources[0].status, "stale");
  assert.equal(calls, 6); // Two market batches and one supply read per refresh window. No per-row requests.
});

const issued = { contract_address: apple, symbol: "AAPLc", name: "Apple", decimals: 8, total_supply: 1, multiplier: 1 };
const unissued = { contract_address: nvidia, symbol: "NVDAc", name: "NVIDIA", decimals: 8, multiplier: 1 };
const asUrl = (input: Parameters<typeof fetch>[0]) => new URL(input instanceof Request ? input.url : input);

test("issuer import follows page tokens, preserves decimals, and checks positive-supply membership independently", async () => {
  const requests: string[] = [];
  const result = await fetchCStocks(async input => {
    const url = asUrl(input);
    requests.push(url.href);
    if (url.searchParams.get("page_token")) return Response.json({ tokens: [unissued] });
    const issuedOnly = url.searchParams.get("include_zero_supply") === "false";
    return new Response(JSON.stringify({ tokens: [issued], ...(!issuedOnly && { next_page_token: "page/2" }) })
      .replace('"multiplier":1', '"multiplier":1.000000000000000001'));
  });
  assert.equal(result.kind, "ok");
  assert.equal(result.value.count, 2);
  assert.equal(result.value.issuedCount, 1);
  assert.equal(result.value.tokens[0].multiplier, "1.000000000000000001");
  assert.deepEqual(new Set(requests), new Set([COINBASE_STOCKS_URL + "?page_size=500", COINBASE_STOCKS_URL + "?page_size=500&page_token=page%2F2",
    COINBASE_STOCKS_URL + "?page_size=500&include_zero_supply=false"]));
  const decoded = decodeCStocks(result.value);
  assert.equal(decoded.kind, "ok");
  assert.deepEqual(decoded.value.rows.map(c => c.row.identity.address), [apple]);
});

test("issuer import declines incomplete, wrong-chain, inconsistent, malformed and rate-limited updates", async () => {
  for (const payload of [{ tokens: [] }, { tokens: [issued, issued] }, { tokens: [issued], incomplete: true },
    { tokens: [issued], next_page_token: "loop" }, { tokens: [{ ...issued, chain_id: 1 }] },
    { tokens: [{ ...issued, contract_address: "0x123" }] }, { tokens: [{ ...issued, total_supply: 0 }] },
    { tokens: [{ ...issued, contract_address: nvidia }] }]) {
    const result = await fetchCStocks(async input => Response.json(asUrl(input).searchParams.has("include_zero_supply") ? { tokens: [issued] } : payload));
    assert.equal(result.kind, "error");
  }
  const response = await fetchCStocks(async () => new Response(null, { status: 429 }));
  assert.deepEqual(response, { kind: "error", error: { code: "ISSUER_UNAVAILABLE" } });
});

test("only the stocks Base lists can enter the embedded catalog, including after a refresh, and every pool belongs to one", () => {
  const listing = JSON.parse(readFileSync(new URL("../../../backend/src/catalog/cstockListing.json", import.meta.url), "utf8"));
  assert.equal(listedStocks.length, 136);
  assert.equal(markets.pools.length, 41);
  assert.deepEqual(manifest.tokens.map(({ symbol, address }) => ({ symbol, address })), listedStocks);
  const count = manifest.count + 1;
  const expanded = { ...manifest, count, issuedCount: count, tokens: [...manifest.tokens, { ...sample, address: "0x" + "7".repeat(40) }] };
  assert.deepEqual(selectCStocks(expanded), ok(manifest));
  assert.equal(selectCStocks(single).kind, "error");
  assert.equal(selectCStocks({ ...manifest, tokens: manifest.tokens.map(t => ({ ...t, symbol: "OTHER" })) }).kind, "error");
  const [first, ...others] = markets.pools;
  assert.equal(selectCStocks(manifest, listing, markets).kind, "ok");
  for (const pools of [[first, first], [{ ...first, symbol: others[0].symbol }], [{ ...first, address: "0x" + "7".repeat(40) }]])
    assert.equal(selectCStocks(manifest, listing, { ...markets, pools }).kind, "error");
});

const request = { search: "", sources: ["stocks" as const], pageSize: 50, cursor: none<string>(), sort: "interleaved-discovery" as const };
const pooled = new Set(markets.pools.map(market => market.address));
/** The rows of the stocks with a pool, in the order of cstockPools.json. */
function pooledRows(items: { row: CatalogRow }[]) {
  const byAddress = new Map(items.map(({ row }) => [row.identity.address, row]));
  return markets.pools.map(({ symbol, address }) => byAddress.get(address) ?? assert.fail("No row for " + symbol));
}
test("one verified pair batch and one Base multicall fill all L2 metrics across concurrent stock views", async () => {
  const now = () => 1_800_000_000_000;
  const fixture = stockFixture(now);
  fixture.options.ageSeconds=86400;
  const read = createProviderReader(backendSettings(), silentLogger, fixture.fetcher, now);
  const pages = await Promise.all([read("stocks", request, none()), read("stocks", request, none())]);
  const page = pages[0];
  assert.equal(page.kind, "ok");
  assert.equal(page.value.warning, undefined);
  assert.equal(page.value.rows.length, 136);
  for (const [i, row] of pooledRows(page.value.rows).entries()) {
    assert(catalogRowSchema.safeParse(row).success);
    const asset = normalizeCatalog(row, scope.deploymentId, execution);
    assert.equal(asset.valuation.primary.status, "available");
    assert.equal(asset.valuation.primary.value.amount, "123.45");
    assert.equal(asset.returns["24h"].status, "available");
    assert.equal(asset.returns["24h"].value.amount, i === 1 ? "0" : "-2.5");
    assert.equal(asset.volume24h.status, "available");
    assert.equal(asset.volume24h.value.amount, i === 1 ? "0" : "10000");
    assert.equal(asset.supplyValue.status, "available");
    assert.equal(asset.supplyValue.value.basis, "total-supply");
    assert.equal(asset.supplyValue.value.amount, "24690");
    assert.equal(asset.capabilities.status, "unverified");
  }
  await read("stocks", request, none());
  assert.deepEqual(fixture.requests.sort(), ["eth_call", "eth_getBlockByNumber", "pairs", "pairs"]);
  assert.deepEqual(fixture.batches.map(batch => batch.length), [30, 11]);
  assert.deepEqual(fixture.batches.flat(), markets.pools.map(market => market.pool));
});

test("a stock without a market reports its supply, says the rest is not reported and never shortens the cache", async () => {
  let time = 1_800_000_000_000;
  const fixture = stockFixture(() => time);
  // The pinned fork is older than some tokens, including three that have a pool now.
  fixture.options.noCode = markets.pools.length - 1;
  const read = createProviderReader(backendSettings(), silentLogger, fixture.fetcher, () => time);
  const page = await read("stocks", request, none());
  assert.equal(page.kind, "ok");
  assert.equal(page.value.warning, undefined);
  const missing = { status: "unavailable", reason: "not-reported" };
  const others = page.value.rows.map(item => item.row).filter(row => !pooled.has(row.identity.address));
  assert.equal(others.length, 95);
  for (const row of others) {
    assert.equal(row.supply.status, "available");
    for (const metric of [row.price, row.volume, row.change, row.supplyValueUsd]) assert.deepEqual(metric, missing);
    assert.deepEqual(row.reportedChanges, []);
  }
  const unissued = pooledRows(page.value.rows)[fixture.options.noCode];
  assert.equal(unissued.price.status, "available");
  for (const metric of [unissued.supply, unissued.supplyValueUsd]) assert.deepEqual(metric, missing);
  time += 29_000;
  await read("stocks", request, none());
  assert.equal(fixture.requests.length, 4);
});

test("prices from one market request survive the other one failing", async () => {
  const fixture = stockFixture();
  fixture.options.failedMarket = 35;
  const page = await createProviderReader(backendSettings(), silentLogger, fixture.fetcher, Date.now)("stocks", request, none());
  assert.equal(page.kind, "ok");
  assert.equal(page.value.warning?.code, "SOURCE_UNAVAILABLE");
  for (const [i, row] of pooledRows(page.value.rows).entries()) {
    if (i < 30) assert.equal(row.price.status, "available");
    else assert.deepEqual(row.price, { status: "unavailable", reason: "provider-failed" });
    assert.equal(row.supply.status, "available");
  }
});

test("foreign pools, reversed assets, duplicate pairs and missing fields never replace independent observations", async () => {
  const fixture = stockFixture();
  const { pairs } = fixture;
  pairs[0].chainId = "ethereum";
  pairs[1].baseToken.address = pairs[2].baseToken.address;
  pairs[2].quoteToken.address = pairs[2].baseToken.address;
  pairs[3].pairAddress = "0x" + "1".repeat(40);
  pairs[4].dexId = "uniswap";
  pairs.push(pairs[5]);
  pairs[6].volume.h24 = -5;
  pairs[7].priceChange.h24 = -120;
  pairs[8].priceUsd = "bad";
  fixture.options.missingSupply = 9;
  const read = createProviderReader(backendSettings(), silentLogger, fixture.fetcher, Date.now);
  const page = await read("stocks", request, none());
  assert.equal(page.kind, "ok");
  assert.equal(page.value.warning?.code, "SOURCE_INVALID_DATA");
  const rows = pooledRows(page.value.rows);
  for (const row of rows.slice(0, 6)) {
    assert.equal(row.price.status, "unavailable");
    assert.equal(row.supply.status, "available");
  }
  assert.equal(rows[6].volume.status, "unavailable");
  assert.equal(rows[6].price.status, "available");
  assert.equal(rows[7].reportedChanges.length, 0);
  assert.equal(rows[8].supplyValueUsd.status, "unavailable");
  assert.equal(rows[8].volume.status, "available");
  assert.equal(rows[9].price.status, "available");
  assert.equal(rows[9].supplyValueUsd.status, "unavailable");
  assert.equal(rows[10].supplyValueUsd.status, "available");
});

test("wrong chain and invalid block timestamps cannot supply token valuation", async () => {
  const now = () => 1800000000000;
  for (const patch of [{chain: 1}, {chain:8453}, {ageSeconds: now()/1000}]) {
    const fixture = stockFixture(now);
    Object.assign(fixture.options, patch);
    const page = await createProviderReader(backendSettings(), silentLogger, fixture.fetcher, Date.now)("stocks", request, none());
    assert.equal(page.kind, "ok");
    assert(pooledRows(page.value.rows).every(row => row.price.status === "available"));
    assert(page.value.rows.every(i => i.row.supplyValueUsd.status === "unavailable"));
  }
});
