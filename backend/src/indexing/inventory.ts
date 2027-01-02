import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  err,
  none,
  ok,
  some,
  type AssetRow,
  type AssetSource,
  type AssetSourceHealth,
} from "@fusion/catalog-contracts";
import type { AssetCollection, CollectionRead } from "../assets/collection.js";
import { mergeAssets, missing } from "../assets/normalize.js";
import type { RegistrationPosition } from "../assets/registry.js";
import { unavailableSource } from "../assets/sourceHealth.js";
import { indexedBaskets } from "./baskets.js";
import { indexedExecution, type CatalogContext, type IndexedContext } from "./features.js";
import { readLaunches, type Launch } from "./launches.js";
import { shareOverlapping } from "./overlap.js";
import { readStocks } from "./stocks.js";
import { withMarket } from "./clankerMarket.js";
import { rankListed } from "./trending.js";

const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const all: AssetSource[] = ["fusion", "clanker", "stocks"];

type Listing = Pick<Launch, "name" | "symbol" | "pair_type" | "block_timestamp"> & { token: string };

/** A listed token that cannot be selected. The reason is generic on purpose:
 * route, registration and proof states stay in the operator views. */
function listedRow(ctx: IndexedContext, item: Listing): AssetRow {
  const { token, name, symbol, pair_type, block_timestamp } = item;
  const absent = missing("not-reported");
  return {
    identity: { chainId: 8453, address: token },
    execution: indexedExecution(ctx),
    classification: "token",
    provenance: ["clanker"],
    ...(pair_type ? { pairType: pair_type } : {}),
    metadata: {
      name: name ?? token,
      symbol: symbol ?? token,
      createdAtMs: block_timestamp === null ? none() : some(block_timestamp * 1000),
      image: none(),
      creator: none(),
    },
    valuation: { primary: absent, alternatives: [] },
    holders: absent,
    supplyValue: absent,
    volume24h: absent,
    returns: { "1h": absent, "4h": absent, "12h": absent, "24h": absent },
    capabilities: { status: "unavailable", deploymentId: ctx.fork.factory, reason: "route-unavailable" },
    extension: { kind: "none" },
  };
}

function launchRow(ctx: IndexedContext, item: Launch): AssetRow {
  const listed = listedRow(ctx, {
    ...item,
    name: item.name ?? item.enriched_name,
    symbol: item.symbol ?? item.enriched_symbol,
  });
  return {
    ...listed,
    valuation: {
      primary:
        item.spot_usdc === null
          ? listed.valuation.primary
          : {
              status: "available",
              value: { amount: item.spot_usdc, currency: "USDC", basis: "market-price", valuationMethod: "route-spot" },
              context: {
                source: "clanker",
                fetchedAtMs: item.checked_at.getTime(),
                measuredAtMs: some(item.checked_at.getTime()),
                block: some({ number: String(ctx.blockNumber), hash: ctx.blockHash }),
                derivation: { kind: "derived", method: "route-spot", inputs: [item.route_digest] },
              },
            },
      alternatives: [],
    },
    capabilities: {
      status: "verified",
      deploymentId: ctx.fork.factory,
      funding: true,
      redemption: true,
      clankerRoute: item.route,
      ...(item.token_decimals !== null && { tokenDecimals: item.token_decimals }),
      block: { number: String(ctx.blockNumber), hash: ctx.blockHash },
    },
  };
}

/** One per API instance. Requests that overlap at one checkpoint run each source read once. */
export function sharedSources() {
  return {
    stocks: shareOverlapping(readStocks),
    launches: shareOverlapping(readLaunches),
    eligibility: shareOverlapping((ctx) => readLaunches(ctx, "eligibility")),
    baskets: shareOverlapping(indexedBaskets),
  };
}

/** Reuse source reads and merged views within this request, including bootstrap's six views.
 * A later lookup, hydration or continuation reads again at its own verified checkpoint. */
export function inventory(context: CatalogContext, shared: ReturnType<typeof sharedSources>) {
  const ctx: IndexedContext = { ...context, store: context.catalog };
  let stocks: ReturnType<typeof readStocks> | undefined;
  let launches: ReturnType<typeof readLaunches> | undefined;
  let baskets: ReturnType<typeof indexedBaskets> | undefined;
  let expiresAt = Infinity;
  const views = new Map<string, ReturnType<CollectionRead>>();
  const execution = indexedExecution(ctx);

  const collect: CollectionRead = async ({ scope, sources = all, addresses, includeTrending, eligibilityOnly }) => {
    if (scope.chainId !== 8453 || scope.deploymentId !== ctx.fork.factory)
      return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    // A restored selection or final review needs at most ten addresses. Do
    // not transfer the entire indexed launch history for that read.
    const keys = addresses && new Set(addresses.map((key) => key.toLowerCase()));
    function launchInventory() {
      if (!sources.includes("clanker")) return undefined;
      if (keys) return readLaunches(ctx, [...keys]);
      if (eligibilityOnly) return launches ?? shared.eligibility(ctx);
      return (launches ??= shared.launches(ctx));
    }
    const [stock, base, fusion] = await Promise.all([
      sources.includes("stocks") ? (stocks ??= shared.stocks(ctx)) : undefined,
      launchInventory(),
      sources.includes("fusion") ? (baskets ??= shared.baskets(ctx)) : undefined,
    ]);
    // Merging and hashing one view is synchronous. Let readiness checks run between views.
    await nextTurn();
    const health: AssetSourceHealth[] = [];
    const rows: AssetRow[] = [];
    const positions = new Map<string, RegistrationPosition>();
    const launchHints: NonNullable<AssetCollection["launchHints"]> = [];
    let clankerRanking: string[] = [];
    let rankedCount = 0;
    let eligibilityComplete = true;
    const binding: unknown[] = [ctx.fork, ctx.blockNumber, ctx.manifestHash, ctx.runtime.manifest];
    if (fusion) {
      if (fusion.kind === "ok" && isDeepStrictEqual(fusion.value.execution, execution)) {
        const { rows: registered, enumeration, fetchedAtMs, registrationPositions } = fusion.value;
        health.push({
          source: "fusion",
          enumeration,
          status: "healthy",
          reason: none(),
          refresh: "idle",
          fetchedAtMs: some(fetchedAtMs),
        });
        rows.push(...registered);
        for (const [key, value] of registrationPositions ?? []) positions.set(key, value);
        binding.push(registered.map((row) => [row.identity.address, row.capabilities]));
      } else health.push(unavailableSource("fusion", "upstream-failure"));
    }
    if (stock) {
      expiresAt = Math.min(expiresAt, stock.expiresAt ?? Infinity);
      health.push(stock.health);
      rows.push(...stock.rows);
      binding.push(stock.rows.map((row) => [row.identity.address, row.capabilities.status]));
    }
    if (base) {
      if (base.kind === "error")
        health.push(
          unavailableSource("clanker", base.error.code === "INVALID_PAGE" ? "invalid-data" : "upstream-failure"),
        );
      else {
        const { progress, listingComplete, checksComplete, launches: tokens, unready, trending, epochs } = base.value;
        eligibilityComplete = checksComplete;
        health.push({
          source: "clanker",
          status: "healthy",
          reason: none(),
          fetchedAtMs: some(Date.now()),
          enumeration: listingComplete ? "complete" : "partial",
          refresh: checksComplete ? "idle" : "refreshing",
        });
        binding.push(epochs, progress.fromBlock, progress.throughBlock);
        const feed = new Map(trending.map((item) => [item.address, item]));
        for (const item of tokens) {
          const row = launchRow(ctx, item);
          rows.push(withMarket(row, feed.get(item.token)));
          expiresAt = Math.min(expiresAt, item.expires_at.getTime());
          if (!positions.has(item.token)) positions.set(item.token, item.launch);
          launchHints.push({ token: item.token, factory: item.issuer, txHash: item.launch.transactionHash });
          binding.push([
            item.launch,
            item.token,
            item.route_digest,
            item.token_decimals,
            item.registration_required,
            row.metadata,
            item.pair_type,
          ]);
        }
        // The remaining rows grant nothing, so they stay out of the eligibility
        // revision. A new ranking must not expire a list someone is scrolling.
        for (const item of unready) {
          rows.push(withMarket(listedRow(ctx, item), feed.get(item.token)));
          if (item.position && !positions.has(item.token)) positions.set(item.token, item.position);
        }
        const indexed = [...tokens, ...unready].map(({ token }): string => token);
        const known = new Set(indexed);
        // Feed order belongs to the ranking alone. Address order keeps the other views stable.
        const unindexed = trending
          .filter(({ address }) => !known.has(address))
          .sort((a, b) => (a.address < b.address ? -1 : 1));
        for (const item of unindexed)
          rows.push(
            withMarket(
              listedRow(ctx, {
                token: item.address,
                name: item.name,
                symbol: item.symbol,
                pair_type: null,
                block_timestamp: null,
              }),
              item,
            ),
          );
        const listed = [...indexed, ...unindexed.map(({ address }) => address)];
        rankedCount = includeTrending ? trending.length : 0;
        clankerRanking = includeTrending ? rankListed(listed, trending) : listed;
      }
    }
    if (ctx.store.signal.aborted || health.every((source) => source.status === "unavailable"))
      return err({ code: "ASSETS_UNAVAILABLE", sources: health });
    const merged = mergeAssets(keys ? rows.filter((row) => keys.has(row.identity.address.toLowerCase())) : rows);
    binding.push(health.map(({ fetchedAtMs, ...state }) => state));
    const eligibilityRevision = digest(binding);
    return ok({
      execution,
      rows: merged,
      sources: health,
      createdAtMs: Date.now(),
      registrationPositions: positions,
      clankerRanking,
      rankedCount,
      eligibilityComplete,
      launchHints: launchHints.filter(({ token }) => !keys || keys.has(token)),
      eligibilityRevision,
      dataRevision: digest([eligibilityRevision, merged, clankerRanking, rankedCount]),
    });
  };
  // The source reads are fixed for this request, so the same view always has the
  // same rows and revisions. Eligibility checks reuse it instead of hashing again.
  const read: CollectionRead = (request) => {
    const { scope, sources = all, addresses, includeTrending = false } = request;
    if (addresses) return collect(request);
    const key = JSON.stringify([scope.chainId, scope.deploymentId, sources, includeTrending, request.eligibilityOnly]);
    const known = views.get(key);
    if (known) return known;
    const view = collect(request);
    views.set(key, view);
    return view;
  };
  return {
    read,
    expired: () => expiresAt <= Date.now(),
    supplies: async () => (await stocks)?.supplies,
  };
}
