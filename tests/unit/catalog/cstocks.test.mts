import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assetDestinationQuery, catalogRowSchema, none, ok, some } from "@fusion/catalog-contracts";
import { normalizeCatalog, mergeAssets } from "../../../backend/src/assets/normalize.js";
import { readAssetView } from "../../../backend/src/assets/load.js";
import { decodeCStocks, readCStocks } from "../../../backend/src/catalog/cstocks.js";
import { COINBASE_STOCKS_URL } from "../../../backend/src/config/constants.js";
import { cStockManifestSchema, issuedAtSnapshot } from "../../../backend/src/catalog/cstockManifest.js";
import { rowImage } from "../../../frontend/src/fusion/assetTable/cells.js";
import { selectCStocks } from "../../../backend/src/catalog/cstockPools.js";
import { fetchCStocks } from "../../../scripts/maintenance/refresh-cstocks.cts";
import { stockDirectory } from "../../helpers/stock-directory.mts";
import { projectStocks } from "../../../backend/src/indexing/stocks.js";
import markets from "../../../backend/src/catalog/cstockPools.json" with {type:"json"};
import listing from "../../../backend/src/catalog/cstockListing.json" with {type:"json"};

const manifest = cStockManifestSchema.parse(JSON.parse(readFileSync(new URL("../../../backend/src/catalog/cstocks.json", import.meta.url), "utf8")));
const apple = "0xb200000000000000000000C2e324d24d7eEcd1fb";
const nvidia = "0xb20000000000000000000078ee7ce2fE4908108C";
const scope = { deploymentId: "stocks-test", chainId: 8453 } as const;
const execution = { kind: "source-chain" } as const;

test("the embedded issuer list keeps the exact issued Base contracts and never imports trading permissions or marks", () => {
  const result = readCStocks();
  assert.equal(result.kind, "ok");
  const { rows, fetchedAtMs } = result.value;
  assert.equal(fetchedAtMs, Date.parse(manifest.fetchedAt));
  assert.equal(rows.length, manifest.issuedCount);
  assert.deepEqual(rows.map(c => c.identity.address), manifest.tokens.filter(issuedAtSnapshot).map(token => token.address));
  for (const row of rows) {
    assert(catalogRowSchema.safeParse(row).success);
    assert.equal(row.identity.chainId, 8453);
    assert.deepEqual(row.provenance, ["stocks"]);
    assert.deepEqual(row.launchedAtMs, none());
    assert.deepEqual(row.reportedChanges, []);
    for (const metric of [row.price, row.change, row.volume, row.supply, row.supplyValueUsd])
      assert.equal(metric.status, "unavailable");
  }
  for (const [address, symbol] of [[apple, "AAPLc"], [nvidia, "NVDAc"]]) {
    const token = rows.find(c => c.identity.address === address);
    assert.equal(token?.symbol, symbol);
    assert.equal(token?.logoUrl.kind, "some");
    assert.equal(manifest.tokens.find(t => t.address === address)?.decimals, 8);
  }
});

test("issuer metadata wins address collisions while Clanker provenance survives", () => {
  const result = readCStocks();
  assert.equal(result.kind, "ok");
  const stock = result.value.rows.find(c => c.identity.address === apple);
  assert(stock);
  const listing = { ...stock, name: "Other name", symbol: "OTHER", provenance: ["clanker" as const] };
  const [merged] = mergeAssets([listing, stock].map(row => normalizeCatalog(row, scope.deploymentId, execution)));
  assert.equal(merged.metadata.symbol, "AAPLc");
  assert.equal(merged.classification, "stock-token");
  assert.deepEqual(new Set(merged.provenance), new Set(["clanker", "stocks"]));
});
const listedStocks = listing.stocks;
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

test("stock directory preserves local search and the reviewed issuer images at the original source date", async () => {
  const data = stockDirectory(scope.deploymentId, execution, {number:"12",hash:"0x"+"12".repeat(32)});
  assert.equal(data.kind, "ok");
  const read = async () => ok(data.value);
  const query = assetDestinationQuery(scope, "stocks");
  const first = await readAssetView(read, query);
  assert.equal(first.kind, "ok");
  assert.equal(first.value.rows.length, manifest.issuedCount);
  assert(first.value.rows.every(row => row.classification === "stock-token"));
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
  for (const search of ["NvdAc", "nvidia corporation", nvidia.toLowerCase()]) {
    const result = await readAssetView(read, { ...query, filters: { ...query.filters, search } });
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.value.rows.map(row => row.identity.address), [nvidia]);
  }
});

test("missing executor evidence keeps every listing disabled, and measured zero supply survives", () => {
  const directory = readCStocks();
  assert.equal(directory.kind, "ok");
  const block = {number:"12",hash:"0x"+"12".repeat(32)};
  const asset = markets.pools[0].address.toLowerCase();
  const measured = { kind: null, supply: 0n, measured_at: new Date(1000) };
  const result = projectStocks(directory.value, scope.deploymentId, execution, block, new Map([[asset, measured]]));
  assert.equal(result.rows.length, 136);
  assert.equal(result.health.status, "stale");
  assert(result.rows.every(r => r.capabilities.status === "unavailable" && r.capabilities.reason === "route-unavailable"));
  const supply = result.supplies.get(asset);
  assert.equal(supply?.status, "available");
  assert.equal(supply.value.raw, "0");
  assert.equal(result.supplies.size, 1);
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
  assert.deepEqual(decoded.value.rows.map(c => c.identity.address), [apple]);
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
