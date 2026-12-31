import {
  ASSET_BOOTSTRAP_PAGES,
  ASSET_DESTINATIONS,
  ASSET_LOOKAHEAD_PAGES,
  ASSET_PAGE_SIZE,
  DISCOVER_TICKER_SIZE,
  DISCOVER_TOP_MARKETS,
  assetDestinationQuery,
  assetRowKey,
  decodeAssetLoadRequestV2,
  none,
  some,
  type AssetDestination,
  type AssetLoadQuery,
  type AssetLoadRequestV2,
  type AssetLoadWireHttpResponseV2,
  type AssetObservationContext,
  type AssetRow,
  type AssetSource,
  type AssetSourceHealth,
  type AssetWireSnapshotV2,
  type DiscoverTotals,
  type ExecutionContext,
} from "@fusion/catalog-contracts";
import { formatUnits } from "../core";
import { formatTokenAmount } from "../live/units";
import { WAD, type PreviewMarket, type PreviewToken, type PreviewVault } from "./market";

const BASE_CHAIN_ID = 8453;
const PREVIEW_CHAIN_ID = 31337;
const SNAPSHOT_TTL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
type Scope = AssetLoadQuery["scope"];
interface SavedSnapshot {
  id: string;
  query: AssetLoadQuery;
  rows: AssetRow[];
  revision: string;
  order: string;
  createdAtMs: number;
}

const stale: AssetLoadWireHttpResponseV2 = { status: 409, body: { code: "STALE_CURSOR" } };
const invalid: AssetLoadWireHttpResponseV2 = { status: 400, body: { code: "INVALID_QUERY" } };
const missing = { status: "unavailable" as const, reason: "insufficient-history" as const };
const usdc = (amount: bigint) => formatTokenAmount(amount, 6);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Answers the asset API from the sample market. The app's own client validates every reply. */
export function createPreviewAssetService(market: PreviewMarket) {
  const snapshots = new Map<string, SavedSnapshot>();
  const forkBlock = market.blockAt(1);
  const execution: ExecutionContext = {
    kind: "fork",
    chainId: PREVIEW_CHAIN_ID,
    instanceId: "preview",
    sourceChainId: BASE_CHAIN_ID,
    forkBlock: { number: String(forkBlock.number), hash: forkBlock.hash },
  };
  let sequence = 0;

  const context = (source: AssetSource, method: string): AssetObservationContext => {
    const { number, hash, timestamp } = market.block;
    return source === "fusion"
      ? {
          source,
          fetchedAtMs: timestamp * 1000,
          measuredAtMs: some(timestamp * 1000),
          block: some({ number: String(number), hash }),
          derivation: { kind: "derived", method, inputs: ["preview"] },
        }
      : {
          source,
          fetchedAtMs: timestamp * 1000,
          measuredAtMs: some(timestamp * 1000),
          block: none(),
          derivation: { kind: "reported" },
        };
  };
  const day = () => ({
    startMs: market.block.timestamp * 1000 - DAY_MS,
    endMs: market.block.timestamp * 1000,
    coverage: "complete" as const,
  });

  function tokenRow(token: PreviewToken, scope: Scope): AssetRow {
    const observed = context(token.source, "sample");
    const available = <T>(value: T) => ({ status: "available" as const, value, context: observed });
    const priced = { currency: "USD" as const, basis: "market-price" as const, valuationMethod: "sample" };
    return {
      identity: { chainId: BASE_CHAIN_ID, address: token.address },
      execution,
      provenance: [token.source],
      classification: token.source === "stocks" ? "stock-token" : "token",
      metadata: {
        name: token.name,
        symbol: token.symbol,
        image: token.image ? some(token.image) : none(),
        creator: some({ address: token.creator, role: "creator" }),
        createdAtMs: some(token.createdAt * 1000),
      },
      valuation: { primary: available({ amount: usdc(token.price), ...priced }), alternatives: [] },
      returns: {
        "1h": missing,
        "4h": missing,
        "12h": missing,
        "24h": available({
          amount: token.change24h.toFixed(2),
          unit: "percentage-points" as const,
          windowHours: 24 as const,
          interval: some(day()),
          coverage: "complete" as const,
          ...priced,
        }),
      },
      supplyValue: available({
        basis: "provider-reported-unknown-supply" as const,
        amount: String(token.supplyValueUsd),
        currency: "USD" as const,
      }),
      volume24h: available({
        amount: String(token.volumeUsd),
        currency: "USD" as const,
        interval: day(),
        venues: ["Sample"],
      }),
      holders: { status: "unavailable", reason: "not-reported" },
      capabilities: {
        status: "verified",
        funding: true,
        redemption: true,
        deploymentId: scope.deploymentId,
        block: { number: String(market.block.number), hash: market.block.hash },
      },
      extension: { kind: "none" },
    };
  }
  function vaultRow(vault: PreviewVault, scope: Scope): AssetRow {
    const method = "stored-route-spot-backing",
      observed = context("fusion", method);
    const available = <T>(value: T) => ({ status: "available" as const, value, context: observed });
    const backing = market.backing(vault),
      { number, hash } = market.block,
      block = { number: String(number), hash };
    const image = vault.image ?? market.imageFor(vault.metadataURI);
    return {
      identity: { chainId: BASE_CHAIN_ID, address: vault.address },
      execution,
      classification: "fusion-portfolio",
      provenance: ["fusion"],
      metadata: {
        name: vault.name,
        symbol: vault.symbol,
        image: image ? some(image) : none(),
        creator: some({ address: vault.creator, role: "creator" }),
        createdAtMs: some(vault.createdAt * 1000),
      },
      valuation: {
        primary: vault.supply
          ? available({
              amount: usdc((backing * WAD) / vault.supply),
              currency: "USDC" as const,
              basis: "nav-per-share" as const,
              valuationMethod: method,
            })
          : { status: "unavailable", reason: "incomplete-valuation" },
        alternatives: [],
      },
      returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing },
      supplyValue: available({
        amount: usdc(backing),
        currency: "USDC" as const,
        basis: "share-supply" as const,
        block,
        supply: {
          raw: String(vault.supply),
          decimals: 18,
          currency: { chainId: BASE_CHAIN_ID, address: vault.address },
        },
      }),
      volume24h: available({
        amount: usdc(vault.volume24h),
        currency: "USDC" as const,
        interval: day(),
        venues: ["Fusion"],
      }),
      holders: { status: "unavailable", reason: "integration-missing" },
      capabilities: { status: "unverified", deploymentId: scope.deploymentId },
      extension: {
        kind: "fusion",
        basket: {
          block,
          supply: some(String(vault.supply)),
          composition: vault.holdings.some(({ asset }) => market.vault(asset)) ? "nested" : "standard",
          executionLegs: vault.holdings.length,
          holdings: vault.holdings.map(({ asset, amount }) => {
            const value = market.value(asset, amount);
            return {
              address: asset,
              kind: market.vault(asset) ? ("child" as const) : ("token" as const),
              quantity: some(String(amount)),
              valueUsdc: some(usdc(value)),
              currentPercent: backing ? some(formatUnits((value * WAD) / backing, 16)) : none(),
              targetBps: none(),
            };
          }),
          exposure: [],
          parents: [],
        },
        backingChange7d: missing,
        backing: available({
          amount: usdc(backing),
          currency: "USDC" as const,
          coverage: "complete" as const,
          valuedConstituents: vault.holdings.length,
          totalConstituents: vault.holdings.length,
          block,
          valuationMethod: method,
        }),
      },
    };
  }

  function rowsFor(query: AssetLoadQuery): AssetRow[] {
    const { sources, search } = query.filters,
      needle = search.trim().toLowerCase();
    const rows = [
      ...(sources.includes("fusion") ? [...market.vaults.values()].map((vault) => vaultRow(vault, query.scope)) : []),
      ...[...market.tokens.values()]
        .filter((token) => sources.includes(token.source))
        .map((token) => tokenRow(token, query.scope)),
    ].filter(
      ({ identity, metadata }) =>
        !needle ||
        [identity.address, metadata.name, metadata.symbol].some((value) => value.toLowerCase().includes(needle)),
    );
    const created = (row: AssetRow) => (row.metadata.createdAtMs.kind === "some" ? row.metadata.createdAtMs.value : 0);
    const traded = (row: AssetRow) => (row.volume24h.status === "available" ? Number(row.volume24h.value.amount) : 0);
    const order: Record<AssetLoadQuery["sort"], (a: AssetRow, b: AssetRow) => number> = {
      name: (a, b) => compare(a.metadata.name.toLowerCase(), b.metadata.name.toLowerCase()),
      newest: (a, b) => created(b) - created(a),
      "interleaved-discovery": (a, b) => created(b) - created(a),
      "provider-trending": (a, b) => traded(b) - traded(a),
    };
    return rows.sort((a, b) => order[query.sort](a, b) || compare(a.identity.address, b.identity.address));
  }
  const health = (sources: readonly AssetSource[]): AssetSourceHealth[] =>
    sources.map((source) => ({
      source,
      status: "healthy",
      reason: none(),
      fetchedAtMs: some(market.block.timestamp * 1000),
      enumeration: "complete",
      refresh: "idle",
    }));
  const revision = () => `r${market.revision}`;
  const order = () => `o${market.vaults.size}`;

  function save(query: AssetLoadQuery): SavedSnapshot {
    const now = Date.now();
    for (const [id, saved] of snapshots) if (saved.createdAtMs + SNAPSHOT_TTL_MS <= now) snapshots.delete(id);
    const saved = {
      id: `s${++sequence}`,
      query,
      rows: rowsFor(query),
      revision: revision(),
      order: order(),
      createdAtMs: now,
    };
    snapshots.set(saved.id, saved);
    return saved;
  }
  function refs(saved: SavedSnapshot, rows: readonly AssetRow[], dictionary: Record<string, AssetRow>): string[] {
    return rows.map((row) => {
      const ref = assetRowKey(saved.query.scope, execution, saved.revision, row.identity.address);
      dictionary[ref] = row;
      return ref;
    });
  }
  function pages(
    saved: SavedSnapshot,
    start: number,
    count: number,
    dictionary: Record<string, AssetRow>,
  ): AssetWireSnapshotV2 {
    const { query, rows } = saved,
      pageCount = Math.max(1, Math.ceil(rows.length / ASSET_PAGE_SIZE)),
      end = Math.min(pageCount, start + count);
    const cursor = (page: number) => `${saved.id}.${page}`;
    return {
      version: 2,
      query,
      snapshotId: saved.id,
      dataRevision: saved.revision,
      orderRevision: saved.order,
      execution,
      createdAtMs: saved.createdAtMs,
      expiresAtMs: saved.createdAtMs + SNAPSHOT_TTL_MS,
      policy: {
        pageSize: ASSET_PAGE_SIZE,
        lookaheadPages: ASSET_LOOKAHEAD_PAGES,
        bootstrapPages: ASSET_BOOTSTRAP_PAGES[query.view],
      },
      pages: Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        return {
          index,
          cursor: cursor(index),
          refs: refs(saved, rows.slice(index * ASSET_PAGE_SIZE, (index + 1) * ASSET_PAGE_SIZE), dictionary),
        };
      }),
      previousCursor: start ? some(cursor(start - 1)) : none(),
      nextCursor: end < pageCount ? some(cursor(end)) : none(),
      exhausted: end === pageCount,
      total: some(rows.length),
      sources: health(query.filters.sources),
      capabilities: {
        supportedSorts:
          query.sort === "provider-trending" ? ["provider-trending"] : ["interleaved-discovery", "newest", "name"],
        vaultColumns: query.view === "discover",
      },
    };
  }
  /** A vault's shares in another vault are left out, so no value is counted twice. */
  function totals(): DiscoverTotals {
    const markets = [...market.vaults.values()]
      .map((vault) => ({
        address: vault.address,
        symbol: vault.symbol,
        direct: vault.holdings.reduce(
          (sum, { asset, amount }) => (market.vault(asset) ? sum : sum + market.value(asset, amount)),
          vault.cash,
        ),
      }))
      .sort((a, b) => (a.direct < b.direct ? 1 : a.direct > b.direct ? -1 : 0));
    const volume = [...market.vaults.values()].reduce((sum, vault) => sum + vault.volume24h, 0n);
    return {
      currency: "USDC",
      volume24h: some({ amount: usdc(volume), complete: true }),
      backing: some({
        amount: usdc(markets.reduce((sum, item) => sum + item.direct, 0n)),
        complete: true,
        stale: false,
      }),
      top: markets
        .slice(0, DISCOVER_TOP_MARKETS)
        .map(({ address, symbol, direct }) => ({ address, symbol, backing: usdc(direct) })),
      more: Math.max(0, markets.length - DISCOVER_TOP_MARKETS),
    };
  }

  function answer(request: AssetLoadRequestV2): AssetLoadWireHttpResponseV2 {
    const scope = "query" in request ? request.query.scope : request.scope;
    const common = { version: 2 as const, scope, epoch: "preview", sequence: ++sequence };
    const observed = { ...common, execution, sources: health(["fusion", "clanker", "stocks"]) };
    const dictionary: Record<string, AssetRow> = {};
    const listed = (query: AssetLoadQuery, addresses: readonly string[]) => {
      const rows = new Map(rowsFor(query).map((row) => [row.identity.address.toLowerCase(), row]));
      return addresses.flatMap((address) => rows.get(address.toLowerCase()) ?? []);
    };
    switch (request.kind) {
      // Nothing is ever pending here, so a hydration token is never issued.
      case "hydrate":
        return stale;
      case "bootstrap": {
        const ready = (name: AssetDestination) => {
          const query = assetDestinationQuery(scope, name);
          return {
            status: "ready" as const,
            snapshot: pages(save(query), 0, ASSET_BOOTSTRAP_PAGES[query.view], dictionary),
          };
        };
        const [discover, all, trending, clanker, stocks, fusion] = ASSET_DESTINATIONS.map(ready);
        if (!discover || !all || !trending || !clanker || !stocks || !fusion) return invalid;
        return {
          status: 200,
          body: {
            ...common,
            kind: "bootstrap",
            dictionary,
            hydration: none(),
            destinations: { discover, all, trending, clanker, stocks, fusion, selected: { status: "local" } },
          },
        };
      }
      case "totals":
        return { status: 200, body: { ...observed, kind: "totals", totals: totals() } };
      case "lookup":
        return {
          status: 200,
          body: { ...observed, kind: "lookup", rows: listed(assetDestinationQuery(scope, "all"), request.addresses) },
        };
      case "query":
        return {
          status: 200,
          body: {
            ...common,
            kind: "query",
            dictionary,
            snapshot: pages(save(request.query), 0, ASSET_BOOTSTRAP_PAGES[request.query.view], dictionary),
          },
        };
      case "refresh": {
        const saved = save(request.query),
          positions = new Map(saved.rows.map((row, i) => [row.identity.address.toLowerCase(), i]));
        const anchor =
          request.anchors
            .map((address) => positions.get(address.toLowerCase()))
            .find((position) => position !== undefined) ?? 0;
        const start = Math.floor(anchor / ASSET_PAGE_SIZE);
        const snapshot = pages(saved, start, 1, dictionary);
        return {
          status: 200,
          body: {
            ...common,
            kind: "refresh",
            snapshot,
            dictionary,
            ...(request.includeTicker &&
              start > 0 && { tickerRefs: refs(saved, saved.rows.slice(0, DISCOVER_TICKER_SIZE), dictionary) }),
          },
        };
      }
      case "continue": {
        const saved = snapshots.get(request.snapshotId),
          [id, page] = request.cursor.split("."),
          start = Number(page);
        if (!saved || id !== saved.id || !Number.isSafeInteger(start) || start * ASSET_PAGE_SIZE >= saved.rows.length)
          return stale;
        return {
          status: 200,
          body: { ...common, kind: "continue", dictionary, snapshot: pages(saved, start, request.count, dictionary) },
        };
      }
      case "check": {
        const { query, snapshotId } = request,
          changed = request.dataRevision !== revision(),
          reordered = request.orderRevision !== order();
        const addresses = [...request.addresses, ...(request.ticker?.addresses ?? [])];
        const rows = !reordered && changed ? listed(query, addresses) : [];
        return {
          status: 200,
          body: {
            ...observed,
            sources: health(query.filters.sources),
            kind: "check",
            query,
            snapshotId,
            dataRevision: revision(),
            orderRevision: order(),
            status: reordered ? "replacement" : rows.length ? "metrics" : "unchanged",
            rows,
          },
        };
      }
    }
  }
  return (input: unknown): AssetLoadWireHttpResponseV2 => {
    const request = decodeAssetLoadRequestV2(input);
    return request.kind === "error" ? invalid : answer(request.value);
  };
}
