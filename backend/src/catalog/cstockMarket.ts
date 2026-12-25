import { formatUnits } from "ethers";
import { z } from "zod";
import {
  addressSchema,
  none,
  ok,
  some,
  type CatalogRow,
  type ObservationContext,
  type Result,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { DEX_SCREENER_PAIRS_URL } from "../config/constants";
import { readCStocks } from "./cstocks";
import markets from "./cstockPools.json";
import type { readStockSupply } from "./cstockSupply";
import type { ProviderPage } from "./providers";

type Body = { body: unknown; fetchedAtMs: number };
type MarketRead = (url: string) => Promise<Result<Body, SourceWarning>>;
type SupplyRead = () => ReturnType<typeof readStockSupply>;
type Page = Result<ProviderPage, SourceWarning>;
const MAX_POOLS_PER_REQUEST = 30;
const batches = Array.from({ length: Math.ceil(markets.pools.length / MAX_POOLS_PER_REQUEST) }, (_, i) => {
  const pools = markets.pools.slice(i * MAX_POOLS_PER_REQUEST, (i + 1) * MAX_POOLS_PER_REQUEST);
  return {
    url: DEX_SCREENER_PAIRS_URL + pools.map((p) => p.pool).join(","),
    tokens: pools.map((p) => p.address.toLowerCase()),
  };
});
const byPool = new Map(markets.pools.map((p) => [p.pool.toLowerCase(), p.address.toLowerCase()]));
const response = z.object({ pairs: z.array(z.unknown()).max(64) });
const pair = z.object({
  chainId: z.literal("base"),
  dexId: z.enum(["aero", "aerodrome"]),
  pairAddress: addressSchema,
  baseToken: z.object({ address: addressSchema }),
  quoteToken: z.object({ address: addressSchema }),
  priceUsd: z.unknown(),
  priceChange: z.unknown(),
  volume: z.unknown(),
});
const price = z
  .string()
  .max(64)
  .regex(/^\d+(?:\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().positive());
const change = z.object({ h24: z.number().min(-100) });
const volume = z.object({ h24: z.number().nonnegative() });
type Pair = z.infer<typeof pair>;
const invalid: SourceWarning = { source: "stocks", code: "SOURCE_INVALID_DATA", retryAtMs: none() };

/** A token search can return a different venue or quote asset. Accept only the exact pinned pool and orientation. */
function indexPairs(body: unknown) {
  const parsed = response.safeParse(body);
  const matches = new Map<string, Pair>();
  const seen = new Set<string>();
  if (!parsed.success) return matches;
  for (const item of parsed.data.pairs) {
    const result = pair.safeParse(item);
    if (!result.success) continue;
    const p = result.data;
    const token = byPool.get(p.pairAddress.toLowerCase());
    if (
      !token ||
      token !== p.baseToken.address.toLowerCase() ||
      p.quoteToken.address.toLowerCase() !== markets.usdc.toLowerCase()
    )
      continue;
    if (seen.has(token)) matches.delete(token);
    else {
      matches.set(token, p);
      seen.add(token);
    }
  }
  return matches;
}

const unavailable = (failed: boolean) => ({
  status: "unavailable" as const,
  reason: failed ? ("provider-failed" as const) : ("invalid-data" as const),
});
const missing = { status: "unavailable", reason: "not-reported" } as const;
const available = <T>(value: T, context: ObservationContext) => ({ status: "available" as const, value, context });

/** Price/volume requests sent together and one block-pinned supply batch per stock window. Identities survive any of them failing. */
export function createStockReader(read: MarketRead, readSupply: SupplyRead, now: () => number) {
  const load = async (): Promise<Page> => {
    const catalog = readCStocks();
    if (catalog.kind === "error") return catalog;
    const [replies, supply] = await Promise.all([Promise.all(batches.map((batch) => read(batch.url))), readSupply()]);
    const stocks = supply.kind === "ok" ? supply.value : undefined;
    const marketOf = new Map(
      batches.flatMap(({ tokens }, i) => {
        const reply = replies[i],
          pairs = indexPairs(reply.kind === "ok" ? reply.value.body : undefined);
        return tokens.map((token) => [token, { failed: reply.kind === "error", pair: pairs.get(token) }] as const);
      }),
    );
    const received = replies.flatMap((reply) => (reply.kind === "ok" ? [reply.value.fetchedAtMs] : []));
    const fetchedAtMs = received.length ? Math.min(...received) : (stocks?.fetchedAtMs ?? catalog.value.fetchedAtMs);
    const context: ObservationContext = { source: "stocks", fetchedAtMs, measuredAtMs: none(), block: none() };
    const interval = {
      startMs: Math.max(0, fetchedAtMs - 86_400_000),
      endMs: fetchedAtMs,
      coverage: "unknown",
    } as const;
    const failure = replies.find((reply) => reply.kind === "error");
    let warning = failure ? failure.error : supply.kind === "error" ? supply.error : undefined;
    const rows = catalog.value.rows.map((candidate) => {
      const token = candidate.row.identity.address.toLowerCase();
      const market = marketOf.get(token),
        p = market?.pair;
      const usd = price.safeParse(p?.priceUsd).data;
      const pct = change.safeParse(p?.priceChange).data?.h24;
      const traded = volume.safeParse(p?.volume).data?.h24;
      const raw = stocks?.raw.get(token);
      const noCode = stocks?.noCode.has(token) ?? false;
      const absent = market ? unavailable(market.failed) : missing;
      const row: CatalogRow = {
        ...candidate.row,
        price: usd === undefined ? absent : available({ amount: usd, unit: "USD" }, context),
        volume: traded === undefined ? absent : available({ amount: traded, unit: "USD", interval }, context),
        change: pct === undefined ? absent : available({ amount: pct, unit: "percentage-points", interval }, context),
        reportedChanges:
          pct === undefined
            ? []
            : [available({ amount: pct, unit: "percentage-points", windowHours: 24, coverage: "unknown" }, context)],
        supply: noCode ? missing : unavailable(!stocks),
        supplyValueUsd: noCode || !market ? missing : unavailable(!stocks || market.failed),
      };
      if (stocks && raw !== undefined) {
        const block = some(stocks.block);
        row.supply = available(
          { raw, decimals: 8, currency: row.identity },
          { source: "stocks", block, fetchedAtMs: stocks.fetchedAtMs, measuredAtMs: some(stocks.measuredAtMs) },
        );
        if (usd !== undefined) {
          const value = Number(formatUnits(raw, 8)) * usd;
          if (Number.isFinite(value))
            row.supplyValueUsd = available(
              { amount: value, unit: "USD" },
              {
                ...context,
                block,
                fetchedAtMs: Math.min(stocks.fetchedAtMs, fetchedAtMs),
                measuredAtMs: some(Math.min(stocks.measuredAtMs, fetchedAtMs)),
              },
            );
        }
      }
      // A stock without a market, or not issued yet at this block, is complete as it is. Only data that should exist can warn.
      const priced = usd !== undefined && pct !== undefined && traded !== undefined;
      if (market && (!priced || (!noCode && row.supplyValueUsd.status !== "available"))) warning ??= invalid;
      return { ...candidate, row };
    });
    return ok({ rows, next: none(), fetchedAtMs, ...(warning && { warning }) });
  };
  let pending: Promise<Page> | undefined;
  let cached: { until: number; page: Page } | undefined;
  return () => {
    if (cached && cached.until > now()) return Promise.resolve(cached.page);
    return (pending ??= load()
      .then((page) => {
        const healthy = page.kind === "ok" && !page.value.warning;
        cached = { until: now() + (healthy ? 30_000 : 5_000), page };
        return page;
      })
      .finally(() => {
        pending = undefined;
      }));
  };
}
