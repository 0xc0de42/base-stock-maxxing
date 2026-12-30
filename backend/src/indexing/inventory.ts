import { createHash } from "node:crypto";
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
import { indexedExecution, type IndexedContext } from "./features.js";
import { readLaunches, type Launch } from "./launches.js";
import { rankedLaunches } from "./trending.js";
import { readStocks } from "./stocks.js";

const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const all: AssetSource[] = ["fusion", "clanker", "stocks"];

function launchRow(ctx: IndexedContext, item: Launch): AssetRow {
  const { token, name, symbol, pair_type, block_timestamp } = item;
  const absent = missing("not-reported");
  const deploymentId = ctx.fork.factory;
  return {
    identity: { chainId: 8453, address: token },
    execution: indexedExecution(ctx),
    classification: "token",
    provenance: ["clanker"],
    ...(pair_type ? { pairType: pair_type } : {}),
    metadata: {
      name: name ?? item.enriched_name ?? token,
      symbol: symbol ?? item.enriched_symbol ?? token,
      createdAtMs: block_timestamp === null ? none() : some(block_timestamp * 1000),
      image: none(),
      creator: none(),
    },
    valuation: {
      primary:
        item.spot_usdc === null
          ? absent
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
    holders: absent,
    supplyValue: absent,
    volume24h: absent,
    returns: { "1h": absent, "4h": absent, "12h": absent, "24h": absent },
    capabilities: {
      status: "verified",
      deploymentId,
      funding: true,
      redemption: true,
      block: { number: String(ctx.blockNumber), hash: ctx.blockHash },
    },
    extension: { kind: "none" },
  };
}

/** Share source reads only within this request, including bootstrap's six views.
 * The next lookup, hydration or continuation obtains new, independently verified evidence. */
export function inventory(ctx: IndexedContext) {
  let stocks: ReturnType<typeof readStocks> | undefined;
  let launches: ReturnType<typeof readLaunches> | undefined;
  let baskets: ReturnType<typeof indexedBaskets> | undefined;
  let expiresAt = Infinity;
  const execution = indexedExecution(ctx);

  const read: CollectionRead = async ({ scope, sources = all, addresses, includeTrending }) => {
    if (scope.chainId !== 8453 || scope.deploymentId !== ctx.fork.factory)
      return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    const [stock, base, fusion] = await Promise.all([
      sources.includes("stocks") ? (stocks ??= readStocks(ctx)) : undefined,
      sources.includes("clanker") ? (launches ??= readLaunches(ctx)) : undefined,
      sources.includes("fusion") ? (baskets ??= indexedBaskets(ctx)) : undefined,
    ]);
    const health: AssetSourceHealth[] = [];
    const rows: AssetRow[] = [];
    const positions = new Map<string, RegistrationPosition>();
    const launchHints: NonNullable<AssetCollection["launchHints"]> = [];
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
        const { progress, launches: tokens, epochs } = base.value;
        health.push({
          source: "clanker",
          status: "healthy",
          reason: none(),
          fetchedAtMs: some(Date.now()),
          enumeration: progress.complete ? "complete" : "partial",
          refresh: progress.complete ? "idle" : "refreshing",
        });
        binding.push(epochs, progress.fromBlock, progress.throughBlock);
        for (const item of tokens) {
          const row = launchRow(ctx, item);
          rows.push(row);
          expiresAt = Math.min(expiresAt, item.expires_at.getTime());
          if (!positions.has(item.token)) positions.set(item.token, item.launch);
          launchHints.push({ token: item.token, factory: item.issuer, txHash: item.launch.transactionHash });
          binding.push([
            item.launch,
            item.token,
            item.route_digest,
            item.registration_required,
            row.metadata,
            item.pair_type,
          ]);
        }
      }
    }
    if (ctx.store.signal.aborted || health.every((source) => source.status === "unavailable"))
      return err({ code: "ASSETS_UNAVAILABLE", sources: health });
    const keys = addresses && new Set(addresses.map((key) => key.toLowerCase()));
    const merged = mergeAssets(keys ? rows.filter((row) => keys.has(row.identity.address.toLowerCase())) : rows);
    binding.push(health.map(({ fetchedAtMs, ...state }) => state));
    const eligibilityRevision = digest(binding);
    const eligible = launchHints.map(({ token }) => token);
    const clankerRanking = includeTrending && eligible.length ? await rankedLaunches(ctx.store, eligible) : eligible;
    return ok({
      execution,
      rows: merged,
      sources: health,
      createdAtMs: Date.now(),
      registrationPositions: positions,
      clankerRanking,
      launchHints: launchHints.filter(({ token }) => !keys || keys.has(token)),
      eligibilityRevision,
      dataRevision: digest([eligibilityRevision, merged, clankerRanking]),
    });
  };
  return {
    read,
    expired: () => expiresAt <= Date.now(),
    supplies: async () => (await stocks)?.supplies,
  };
}
