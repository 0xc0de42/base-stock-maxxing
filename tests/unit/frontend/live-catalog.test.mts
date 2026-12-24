import { marketFixture } from "../../helpers/fixtures.cts";
import { none, type CatalogRow } from "@fusion/catalog-contracts";
import { pickerCatalogAsset, pickerCatalogQuery } from "../../../frontend/src/fusion/create/picker.ts";
import type { AssetInfo } from "../../../frontend/src/fusion/core.ts";
type LoadedModules = {
  "../../../frontend/src/fusion/catalog/types.ts": typeof import("../../../frontend/src/fusion/catalog/types.ts");
  "../../../frontend/src/fusion/catalog/selection.ts": typeof import("../../../frontend/src/fusion/catalog/selection.ts");
  "../../../frontend/src/fusion/live/h0.ts": typeof import("../../../frontend/src/fusion/live/h0.ts");
  "../../../frontend/src/fusion/registryAssets.ts": typeof import("../../../frontend/src/fusion/registryAssets.ts");
};
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { BigNumberish, getAddress, toBeHex } from "ethers";

async function load<K extends keyof LoadedModules>(
  path: K,
): Promise<LoadedModules[K]> {
  const bundle = await build({
    entryPoints: [new URL(path, import.meta.url).pathname],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const module = { exports: {} as LoadedModules[K] };
  Function(
    "module",
    "exports",
    bundle.outputFiles[0].text,
  )(module, module.exports);
  return module.exports;
}
const [types, selection, h0, registry] = await Promise.all([
  load("../../../frontend/src/fusion/catalog/types.ts"),
  load("../../../frontend/src/fusion/catalog/selection.ts"),
  load("../../../frontend/src/fusion/live/h0.ts"),
  load("../../../frontend/src/fusion/registryAssets.ts"),
]);
const address = (n: BigNumberish) => getAddress(toBeHex(n, 20));
const now = 1_800_000_000_000;
const asset = (
  n: number,
  source: NonNullable<AssetInfo["sources"]>[number] = "clanker",
  extra: Partial<AssetInfo> = {},
): AssetInfo => ({
  chainId: 8453,
  address: address(n),
  symbol: `T${n}`,
  name: `Token ${n}`,
  nameKey: "",
  group: "graduate",
  category: "unknown",
  pool: null,
  change: 0,
  sources: [source],
  launchVenue: source === "clanker" ? source : undefined,
  capability: { inKind: "unknown", quote: "unknown" },
  ...extra,
});
const noFilters = {
  groups: [],
  minCap: 0,
  gainers: false,
  eligibleOnly: false,
};

test("identity dedup merges provenance and keeps stock classification independent of launch venue", () => {
  const c = asset(1, "clanker", {
    trending: { creator: address(9), createdAt: "2026-01-01T00:00:00Z" },
    logoURI: "https://example.org/token.png",
  });
  const stock = asset(1, "stocks", { category: "stock", group: "stock" });
  assert.equal(
    types.mergeAsset(c, stock).launchVenue,
    "clanker",
    "stock classification must not erase native origin",
  );
  const registered = asset(1, "fusion", {
    symbol: "VERIFIED",
    source: "fusion-registry",
    launchVenue: "clanker",
    fusionRegistration: {
      vault: address(8),
      factory: address(7),
      venue: "clanker" as const,
    },
    trending: { creator: address(10) },
  });
  const rows = types.mergeCatalogRows([[c], [stock], [registered]]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].sources, ["clanker", "stocks", "fusion"]);
  assert.equal(rows[0].category, "stock");
  assert.equal(rows[0].launchVenue, "clanker");
  assert.equal(rows[0].symbol, "VERIFIED");
  assert.equal(rows[0].trending!.createdAt, c.trending!.createdAt);
  assert.equal(rows[0].logoURI, c.logoURI);
  assert.equal(
    types.mergeCatalogRows([[c], [{ ...c, chainId: 31337 }]]).length,
    2,
  );
  assert.throws(
    () => types.mergeAsset(c, { ...c, chainId: 1 }),
    /different chains/,
  );
});

test("selected search uses retained metadata without remote sources and full-day filters exclude unknown periods", () => {
  assert.deepEqual(selection.UNIFIED_PICK_SCOPES, ["all", "selected", "trending", "clanker", "stocks", "fusion"]);
  assert.deepEqual(selection.LEGACY_PICK_SCOPES, ["all", "selected", "clanker", "stocks", "trending", "fusion"]);
  const selected = [
    asset(1, "stocks", { symbol: "ALPHA" }),
    asset(2, "clanker", { symbol: "BETA" }),
  ];
  assert.deepEqual(selection.sourcesForScope("selected"), []);
  assert.deepEqual(selection.sourcesForScope("fusion"), []);
  assert.deepEqual(selection.sourcesForScope("all"), [
    "clanker",
    "stocks",
  ]);
  assert.deepEqual(selection.sourcesForScope("trending"), [
    "clanker",
    "stocks",
  ]);
  assert.deepEqual(
    selection
      .pickerRows("selected", [], [], selected, "alpha", noFilters)
      .map((a) => a.symbol),
    ["ALPHA"],
  );
  const shortWindow = asset(3, "clanker", {
    change: 50,
    trending: { changes: [50, null, null, null] },
  });
  const fullWindow = asset(4, "clanker", {
    catalogMetrics: {
      source: "clanker",
      observedAt: now,
      changes: [1, 2, 3, 4],
    },
  });
  assert.deepEqual(
    selection
      .pickerRows(
        "all",
        [shortWindow, fullWindow],
        [],
        [],
        "",
        { ...noFilters, gainers: true },
        now,
      )
      .map((a) => a.address),
    [fullWindow.address],
  );
  assert.equal(
    selection.pickerRows(
      "all",
      [fullWindow],
      [],
      [],
      "",
      { ...noFilters, gainers: true },
      now + 121_000,
    ).length,
    0,
  );
});

test("provider filters and sorting inspect loaded candidates before display slicing", () => {
  const rows = Array.from({ length: 75 }, (_, i) =>
    asset(i + 1, "clanker", {
      catalogMetrics: {
        source: "clanker",
        observedAt: now,
        supplyValueUsd: i === 74 ? 10_000_000 : 1,
        volume24hUsd: i,
      },
    }),
  );
  const matches = selection.pickerRows(
    "all",
    rows,
    [],
    [],
    "",
    { ...noFilters, minCap: 1_000_000 },
    now,
  );
  assert.equal(matches[0].address, rows[74].address);
  assert.equal(
    selection
      .sortAssetRows(rows, { key: "mcap", dir: "desc" }, now)
      .slice(0, 50)[0].address,
    rows[74].address,
  );
  assert.equal(
    selection.pickerRows(
      "all",
      rows,
      [],
      [],
      "",
      { ...noFilters, eligibleOnly: true },
      now,
    ).length,
    0,
  );
});

test("blended trending alternates source order and does not merge proprietary ranks", () => {
  const rows = types.mergeCatalogRows(
    [
      [asset(1), asset(2)],
      [asset(3, "stocks"), asset(4, "stocks")],
    ],
    true,
  );
  assert.deepEqual(
    rows.map((a) => a.symbol),
    ["T1", "T3", "T2", "T4"],
  );
  assert.match(types.TRENDING_COVERAGE, /not comparable/);
});

test("Trending includes stock/operator candidates and registry-only Fusion portfolios with identity dedup", () => {
  const clanker = asset(1, "clanker", {
    catalogMetrics: { source: "clanker", observedAt: now, volume24hUsd: 30 },
  });
  const secondLaunch = asset(2, "clanker", {
    catalogMetrics: { source: "clanker", observedAt: now, volume24hUsd: 70 },
  });
  const stock = asset(3, "stocks", { category: "stock", group: "stock" });
  const operator = asset(4, "operator", {
    launchVenue: undefined,
    category: "stock",
    group: "stock",
  });
  const registered = (n: number, venue: "clanker") =>
    asset(n, "fusion", {
      symbol: `FUS_${n}`,
      launchVenue: venue,
      fusionRegistration: {
        vault: address(n + 20),
        factory: address(n + 30),
        venue,
      },
    });
  const rows = selection.pickerRows(
    "trending",
    [
      ...types.mergeCatalogRows([[clanker, secondLaunch], [stock]], true),
      operator,
    ],
    [
      registered(1, "clanker"),
      registered(5, "clanker"),
      registered(6, "clanker"),
    ],
    [],
    "",
    noFilters,
    now,
  );
  assert.deepEqual(
    rows.map((row) => row.address),
    [1, 3, 2, 4, 5, 6].map(address),
  );
  assert.equal(rows[0].symbol, "FUS_1");
  assert.deepEqual(rows[0].sources, ["clanker", "fusion"]);
  assert.equal(
    rows.find((row: { address: string }) => row.address === address(3))!
      .category,
    "stock",
  );
  assert.equal(
    rows.find((row: { address: string }) => row.address === address(4))!
      .capability!.inKind,
    "unknown",
  );
  assert.equal(
    rows.find((row: { address: string }) => row.address === address(5))!
      .launchVenue,
    "clanker",
  );
  assert.equal(
    rows.find((row: { address: string }) => row.address === address(6))!
      .launchVenue,
    "clanker",
  );
  assert.deepEqual(
    selection
      .sortAssetRows(rows, { key: "volume", dir: "desc" }, now)
      .slice(0, 2)
      .map((row) => row.address),
    [address(2), address(1)],
  );
  assert.equal(
    selection.pickerRows(
      "trending",
      [clanker],
      [{ ...registered(1, "clanker"), chainId: 31337 }],
      [],
      "",
      noFilters,
      now,
    ).length,
    2,
  );
});

function stockRow(index: number): CatalogRow {
  const missing = { status: "unavailable", reason: "not-reported" } as const;
  return {
    identity: { chainId: 8453, address: address(index) },
    execution: { kind: "source-chain" },
    name: `Stock ${index}`, symbol: `EXAMPLE${index}`, provenance: ["stocks"],
    logoUrl: none(), creator: none(), launchedAtMs: none(), reportedChanges: [],
    price: missing, volume: missing, change: missing, supply: missing, supplyValueUsd: missing,
  };
}

test("legacy stocks and trending request stock candidates without granting a venue or eligibility", () => {
  for (const scope of ["stocks", "trending"] as const) {
    const query = pickerCatalogQuery(scope, " EXAMPLE ");
    assert.equal(query.search, "EXAMPLE");
    assert.deepEqual(query.sources, scope === "stocks" ? ["stocks"] : ["clanker", "stocks"]);
    assert.equal(query.sort, scope === "stocks" ? "newest" : "interleaved-discovery");
    const stock = pickerCatalogAsset(stockRow(5), 8453);
    assert.deepEqual(selection.pickerRows(scope, [stock], [], [], query.search, noFilters), [stock]);
    assert.deepEqual(selection.pickerRows(scope, [stock], [], [], "cStocks", noFilters), [stock]);
    assert.equal(types.matchesAsset(asset(6, "operator", { category: "stock" }), "cStocks"), false);
    assert.equal(stock.category, "stock");
    assert.equal(stock.launchVenue, undefined);
    assert.deepEqual(stock.capability, { inKind: "unknown", quote: "unknown" });
    assert.equal(stock.marketCap, undefined);
    assert.equal(stock.change, undefined);
  }
});

test("Fusion discovery excludes every external catalog row and retains verified timestamp and venue", () => {
  const block = { number: 9, hash: toBeHex(9, 32), timestamp: now / 1000 };
  const market = marketFixture({
    token: { address: address(1), symbol: "FUS", name: "Fusion", decimals: 18 },
    venue: "clanker" as const,
    vault: address(2),
    factory: address(3),
    creator: address(4),
    launchBlock: 8,
    launchTimestamp: block.timestamp - 3600,
  });
  const snapshot = {
    venue: "clanker" as const,
    chainId: 8453,
    factory: address(3),
    block,
    quote: {
      address: address(5),
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
    },
    markets: [market],
    warnings: [],
  };
  const rows = h0.h0Rows(snapshot, [
    asset(7),
    asset(1, "clanker", { logoURI: "https://example.org/fusion.png" }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].market, market);
  assert.equal(rows[0].index.launchedAt, market.launchTimestamp);
  assert.equal(rows[0].index.launchVenue, "clanker");
  assert.equal(h0.h0Rows(undefined, [asset(7)]).length, 0);
  const mapped =
    registry.registryAssets(snapshot)[market.token.address.toLowerCase()];
  assert.equal(mapped.fusionRegistration!.factory, market.factory);
  assert.equal(
    mapped.trending!.createdAt,
    new Date(market.launchTimestamp! * 1000).toISOString(),
  );
});
