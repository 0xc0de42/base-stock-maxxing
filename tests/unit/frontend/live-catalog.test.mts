import { marketFixture } from "../../helpers/fixtures.cts";
import { err, none, ok, type CatalogRow } from "@fusion/catalog-contracts";
import { createCatalogHandler, createCatalogService } from "../../../backend/src/catalog/service.ts";
import { pickerCatalogAsset, pickerCatalogQuery } from "../../../frontend/src/fusion/create/picker.ts";
import { present } from "../../../scripts/lib/values.cts";
import type { AssetInfo } from "../../../frontend/src/fusion/core.ts";
import { arrayValue, recordValue, stringValue } from "../../helpers/assert-values.cts";
type LoadedModules = {
  "../../../frontend/app/api/assets/route.ts": typeof import("../../../frontend/app/api/assets/route.ts");
  "../../../frontend/src/fusion/catalog/types.ts": typeof import("../../../frontend/src/fusion/catalog/types.ts");
  "../../../frontend/src/fusion/catalog/selection.ts": typeof import("../../../frontend/src/fusion/catalog/selection.ts");
  "../../../frontend/src/fusion/catalog/client.ts": typeof import("../../../frontend/src/fusion/catalog/client.ts");
  "../../../frontend/src/fusion/live/venues/bankr-index.ts": typeof import("../../../frontend/src/fusion/live/venues/bankr-index.ts");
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
const [types, selection, client, bankr, h0, registry, route] = await Promise.all([
  load("../../../frontend/src/fusion/catalog/types.ts"),
  load("../../../frontend/src/fusion/catalog/selection.ts"),
  load("../../../frontend/src/fusion/catalog/client.ts"),
  load("../../../frontend/src/fusion/live/venues/bankr-index.ts"),
  load("../../../frontend/src/fusion/live/h0.ts"),
  load("../../../frontend/src/fusion/registryAssets.ts"),
  load("../../../frontend/app/api/assets/route.ts"),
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
  launchVenue: source === "clanker" || source === "bankr" ? source : undefined,
  capability: { inKind: "unknown", quote: "unknown" },
  ...extra,
});
const page = (
  source: string | null,
  assets: AssetInfo[],
  nextCursor: string | null = null,
  extra = {},
) => ({
  source,
  chainId: 8453,
  assets,
  nextCursor,
  incomplete: false,
  observedAt: now,
  coverage: `${source} fixture`,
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
  assert.equal(
    types.mergeAsset(c, asset(1, "bankr")).launchVenue,
    undefined,
    "conflicting catalog claims do not establish origin",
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
    asset(1, "bankr", { symbol: "ALPHA" }),
    asset(2, "clanker", { symbol: "BETA" }),
  ];
  assert.deepEqual(selection.sourcesForScope("selected"), []);
  assert.deepEqual(selection.sourcesForScope("fusion"), []);
  assert.deepEqual(selection.sourcesForScope("all"), [
    "clanker",
    "bankr",
    "stocks",
  ]);
  assert.deepEqual(selection.sourcesForScope("trending"), [
    "clanker",
    "bankr",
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
    asset(i + 1, "bankr", {
      catalogMetrics: {
        source: "bankr",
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
      [asset(3, "bankr"), asset(4, "bankr")],
    ],
    true,
  );
  assert.deepEqual(
    rows.map((a) => a.symbol),
    ["T1", "T3", "T2", "T4"],
  );
  assert.match(types.TRENDING_COVERAGE, /not comparable/);
});

test("Trending includes stock/operator candidates and both registry-only Fusion venues with identity dedup", () => {
  const clanker = asset(1, "clanker", {
    catalogMetrics: { source: "clanker", observedAt: now, volume24hUsd: 30 },
  });
  const nativeBankr = asset(2, "bankr", {
    catalogMetrics: { source: "bankr", observedAt: now, volume24hUsd: 70 },
  });
  const stock = asset(3, "stocks", { category: "stock", group: "stock" });
  const operator = asset(4, "operator", {
    launchVenue: undefined,
    category: "stock",
    group: "stock",
  });
  const registered = (n: number, venue: "clanker" | "bankr") =>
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
      ...types.mergeCatalogRows([[clanker], [nativeBankr], [stock]], true),
      operator,
    ],
    [
      registered(1, "clanker"),
      registered(5, "clanker"),
      registered(6, "bankr"),
    ],
    [],
    "",
    noFilters,
    now,
  );
  assert.deepEqual(
    rows.map((row) => row.address),
    [1, 2, 3, 4, 5, 6].map(address),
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
    "bankr",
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

test("catalog source failure, completeness and cursors are independent", async () => {
  const seen: unknown = [];
  const store = new client.CatalogStore(
    "",
    "recent",
    ["clanker", "bankr", "stocks"],
    async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(
          input instanceof Request ? input.url : input,
          "https://test.local",
        ),
        source = url.searchParams.get("source"),
        cursor = url.searchParams.get("cursor");
      arrayValue(seen).push([source, cursor]);
      if (source === "bankr")
        return new Response("unavailable", { status: 503 });
      if (source === "stocks")
        return Response.json(
          page(source, [asset(6, "stocks")], null, { incomplete: true }),
        );
      return Response.json(
        page(source, [asset(cursor ? 2 : 1)], cursor ? null : "next-clanker"),
      );
    },
    () => now,
  );
  await store.start();
  const state = store.getSnapshot();
  assert.equal(state.assets.length, 2);
  assert.match(
    present(
      state.statuses.find((s: { source: string }) => s.source === "bankr")!
        .error,
    ),
    /unavailable/,
  );
  assert.equal(
    state.statuses.find((s: { source: string }) => s.source === "stocks")!
      .incomplete,
    true,
  );
  await store.more();
  assert.deepEqual(seen, [
    ["clanker", null],
    ["bankr", null],
    ["stocks", null],
    ["clanker", "next-clanker"],
  ]);
  assert.equal(store.getSnapshot().assets.length, 3);
  assert.equal(store.getSnapshot().hasMore, false);
});

test("expired catalog refresh replaces rankings and refuses repeated cursors", async () => {
  let clock = now,
    calls = 0;
  const store = new client.CatalogStore(
    "",
    "trending",
    ["bankr"],
    async (input: Parameters<typeof fetch>[0]) => {
      calls++;
      const cursor = new URL(
        input instanceof Request ? input.url : input,
        "https://test.local",
      ).searchParams.get("cursor");
      return Response.json(
        page("bankr", [asset(calls, "bankr")], cursor ? "same" : "same"),
      );
    },
    () => clock,
  );
  await store.start();
  await store.more();
  assert.match(present(store.getSnapshot().statuses[0].error), /repeated/);
  assert.equal(store.getSnapshot().assets.length, 1);
  clock += client.CATALOG_REFRESH_MS + 1;
  await store.refreshExpired();
  assert.equal(store.getSnapshot().statuses[0].error, undefined);
  assert.equal(store.getSnapshot().assets[0].symbol, "T3");
});

test("a superseded page cannot replace a refreshed source even when fetch ignores abort", async () => {
  let calls = 0;
  const { promise: initial, resolve: finish } =
    Promise.withResolvers<Response>();
  const store = new client.CatalogStore(
    "",
    "recent",
    ["clanker"],
    async () => {
      calls++;
      if (calls === 1) return initial;
      return Response.json(page("clanker", [asset(2)]));
    },
    () => now,
  );
  const old = store.page("clanker");
  await store.refresh("clanker");
  finish(Response.json(page("clanker", [asset(1)])));
  await old;
  assert.equal(store.getSnapshot().assets[0].symbol, "T2");
});

test("Bankr decoding rejects other chains/providers and does not treat unpriced zero volume as data", () => {
  const row = {
    chain: "base",
    provider: "bankr_v4",
    tokenAddress: address(1),
    poolId: toBeHex(2, 32),
    symbol: "BN",
    name: "Bankr token",
    launcher: address(3),
    deployedAt: "2026-01-01T00:00:00Z",
    market: { priceUsd: null, marketCapUsd: null, volume24hUsd: 0 },
  };
  const result = bankr.decodeBankrAsset(row, now);
  assert.equal(result!.launchVenue, "bankr");
  assert.equal(result!.catalogMetrics!.volume24hUsd, undefined);
  assert.equal(result!.capability!.inKind, "unknown");
  assert.equal(
    bankr.decodeBankrAsset({ ...row, chain: "ethereum" }),
    undefined,
  );
  assert.equal(
    bankr.decodeBankrAsset({ ...row, provider: "doppler" }),
    undefined,
  );
  assert.equal(bankr.decodeBankrAsset({ ...row, poolId: "0x01" }), undefined);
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
    assert.deepEqual(query.sources, scope === "stocks" ? ["stocks"] : ["clanker", "bankr", "stocks"]);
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

test("legacy stock pages use only the backend catalog and preserve opaque continuations", async (context) => {
  const backend = createCatalogHandler(createCatalogService(async () => ok({
    rows: [1, 2].map(index => ({ row: stockRow(index), launchedAtMs: none() })),
    fetchedAtMs: now, next: none(),
  })));
  const calls: URL[] = [];
  context.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    calls.push(input);
    return backend(new Request(input, init));
  });
  const request = (cursor = "") => route.GET(new Request(
    `https://frontend.test/api/assets?source=stocks&q=EXAMPLE&sortBy=trending&limit=1${cursor}`,
  ));
  const first = recordValue(await (await request()).json());
  assert.equal(first.source, "stocks");
  assert.equal(first.observedAt, now);
  const asset = recordValue(arrayValue(first.assets)[0]);
  assert.equal(asset.symbol, "EXAMPLE1");
  assert.equal(asset.source, "stock-catalog");
  assert.equal(asset.category, "stock");
  assert.deepEqual(asset.sources, ["stocks"]);
  assert.equal(asset.launchVenue, undefined);
  assert.deepEqual(asset.capability, { inKind: "unknown", quote: "unknown" });
  const cursor = stringValue(first.nextCursor);
  const last = recordValue(await (await request(`&cursor=${encodeURIComponent(cursor)}`)).json());
  assert.equal(recordValue(arrayValue(last.assets)[0]).symbol, "EXAMPLE2");
  assert.equal(last.nextCursor, null);
  assert.equal((await request("&cursor=expired")).status, 409);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].searchParams.get("cursor"), cursor);
  for (const url of calls) {
    assert.equal(url.pathname, "/api/v1/assets");
    assert.equal(url.searchParams.get("sources"), "stocks");
    assert.equal(url.searchParams.get("q"), "EXAMPLE");
    assert.equal(url.searchParams.get("sort"), "interleaved-discovery");
    assert.equal(url.searchParams.get("limit"), "1");
  }
});

test("legacy stocks mark cached reads incomplete and surface backend outages", async (context) => {
  let clock = now;
  const backend = createCatalogHandler(createCatalogService(async source => clock === now
    ? ok({ rows: [{ row: stockRow(1), launchedAtMs: none() }], fetchedAtMs: now, next: none() })
    : err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() }), () => clock));
  context.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) =>
    backend(new Request(input, init)));
  const request = () => route.GET(new Request("https://frontend.test/api/assets?source=stocks"));
  assert.equal(recordValue(await (await request()).json()).incomplete, false);
  clock += 11_000;
  const fallback = recordValue(await (await request()).json());
  assert.equal(fallback.incomplete, true);
  assert.equal(fallback.observedAt, now);
  assert.equal(arrayValue(fallback.assets).length, 1);
  clock += 300_000;
  const unavailable = await request();
  assert.equal(unavailable.status, 502);
  assert.equal(recordValue(await unavailable.json()).assets, undefined);
});

test("Bankr launch discovery keeps its bounded public endpoint and partial coverage", async (context) => {
  const calls: URL[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (
      input: string | URL,
      init: {
        credentials: unknown;
        redirect: unknown;
        method: unknown;
        headers: { [x: string]: unknown };
      },
    ) => {
      const url = new URL(input);
      calls.push(url);
      assert.equal(url.origin, "https://api.bankr.bot");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(init.method, undefined);
      assert.equal(init.headers["X-API-Key"], undefined);
      assert.equal(url.pathname, "/launches");
      return Response.json({
        launches: [],
        nextCursor: null,
        incomplete: { code: "INDEX_UNAVAILABLE", chains: ["base"] },
      });
    },
  );
  const response = await route.GET(new Request("https://frontend.test/api/assets?source=bankr&q=review-test"));
  assert.equal(response.status, 200);
  const launches = recordValue(await response.json());
  assert.equal(launches.incomplete, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get("provider"), "bankr_v4");
  assert.equal(calls[0].searchParams.get("visibility"), "all");
  assert.equal(calls[0].searchParams.get("limit"), "20");
});

test("Fusion discovery excludes every external catalog row and retains verified timestamp and venue", () => {
  const block = { number: 9, hash: toBeHex(9, 32), timestamp: now / 1000 };
  const market = marketFixture({
    token: { address: address(1), symbol: "FUS", name: "Fusion", decimals: 18 },
    venue: "bankr" as const,
    vault: address(2),
    factory: address(3),
    creator: address(4),
    launchBlock: 8,
    launchTimestamp: block.timestamp - 3600,
  });
  const snapshot = {
    venue: "bankr" as const,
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
    asset(1, "bankr", { logoURI: "https://example.org/fusion.png" }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].market, market);
  assert.equal(rows[0].index.launchedAt, market.launchTimestamp);
  assert.equal(rows[0].index.launchVenue, "bankr");
  assert.equal(h0.h0Rows(undefined, [asset(7)]).length, 0);
  const mapped =
    registry.registryAssets(snapshot)[market.token.address.toLowerCase()];
  assert.equal(mapped.fusionRegistration!.factory, market.factory);
  assert.equal(
    mapped.trending!.createdAt,
    new Date(market.launchTimestamp! * 1000).toISOString(),
  );
});
