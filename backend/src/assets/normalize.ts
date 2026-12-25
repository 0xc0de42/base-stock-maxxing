import {
  assetRowSchema,
  none,
  some,
  type AssetRow,
  type CatalogRow,
  type ExecutionContext,
  type ObservationContext,
} from "@fusion/catalog-contracts";

export const missing = (
  reason:
    | "integration-missing"
    | "not-reported"
    | "insufficient-history"
    | "incomplete-valuation"
    | "upstream-failure"
    | "invalid-data" = "integration-missing",
) => ({ status: "unavailable", reason }) as const;
/** Expand JS provider numbers without exponent notation; provider precision is retained, not invented. */
export function decimal(value: number): string {
  const [mantissa, exponent] = String(value).toLowerCase().split("e");
  if (!exponent) return mantissa;
  const negative = mantissa.startsWith("-");
  const [whole, fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const digits = whole + fraction,
    position = whole.length + Number(exponent);
  const result =
    position <= 0
      ? `0.${"0".repeat(-position)}${digits}`
      : position >= digits.length
        ? digits + "0".repeat(position - digits.length)
        : `${digits.slice(0, position)}.${digits.slice(position)}`;
  return negative ? `-${result}` : result;
}
const context = (value: ObservationContext) => ({ ...value, derivation: { kind: "reported" as const } });
const stockMarket = "Aerodrome CL10 · DEX Screener";
type Present<T> =
  | { status: "available"; value: T; context: ObservationContext }
  | { status: "stale"; value: T; context: ObservationContext; staleSinceMs: number };
function map<A, B>(
  observation:
    Present<A> | { status: "unavailable"; reason: string } | { status: "inapplicable"; reason: "not-a-product-metric" },
  convert: (value: A) => B,
) {
  if (observation.status === "inapplicable") return observation;
  if (observation.status === "unavailable")
    return missing(
      observation.reason === "provider-failed"
        ? "upstream-failure"
        : observation.reason === "invalid-data"
          ? "invalid-data"
          : "not-reported",
    );
  return { ...observation, value: convert(observation.value), context: context(observation.context) };
}

/** A stock's token supply is measured on Base. The paired market supplies the USD mark. */
function normalizeSupplyValue(row: CatalogRow): AssetRow["supplyValue"] {
  const { supply, supplyValueUsd, price } = row;
  const valuation = map(supplyValueUsd, (value) => ({
    amount: decimal(value.amount),
    currency: "USD" as const,
    basis: "provider-reported-unknown-supply" as const,
  }));
  if ((valuation.status !== "available" && valuation.status !== "stale") || valuation.context.source !== "stocks")
    return valuation;
  if (
    (supply.status !== "available" && supply.status !== "stale") ||
    supply.context.block.kind !== "some" ||
    (price.status !== "available" && price.status !== "stale") ||
    supply.context.source !== "stocks" ||
    price.context.source !== "stocks"
  )
    return missing("incomplete-valuation");
  const block = supply.context.block.value;
  if (
    valuation.context.block.kind === "some" &&
    (valuation.context.block.value.number !== block.number ||
      valuation.context.block.value.hash.toLowerCase() !== block.hash.toLowerCase())
  )
    return missing("invalid-data");
  const stale = [valuation, supply, price].find((observation) => observation.status === "stale");
  return {
    ...(stale ? { status: "stale" as const, staleSinceMs: stale.staleSinceMs } : { status: "available" as const }),
    value: { ...valuation.value, basis: "total-supply", block, supply: supply.value },
    context: {
      ...valuation.context,
      block: supply.context.block,
      derivation: {
        kind: "derived",
        method: "totalSupply × USD market price",
        inputs: [
          `${row.identity.address}:totalSupply:${block.hash}`,
          `${stockMarket}:${decimal(price.value.amount)} USD`,
        ],
      },
    },
  };
}

export function normalizeCatalog(
  row: CatalogRow,
  deploymentId: string,
  execution: ExecutionContext,
  observedAtMs?: number,
): AssetRow {
  const stock = row.provenance.includes("stocks");
  const valuationMethod = stock ? stockMarket : "provider-market";
  const returns: AssetRow["returns"] = { "1h": missing(), "4h": missing(), "12h": missing(), "24h": missing() };
  for (const change of row.reportedChanges) {
    if (change.status !== "available" && change.status !== "stale") continue;
    const { windowHours, coverage } = change.value;
    const endMs =
      change.context.measuredAtMs.kind === "some" ? change.context.measuredAtMs.value : change.context.fetchedAtMs;
    const nominal = Math.max(0, endMs - windowHours * 3_600_000);
    const startMs = coverage === "partial" && row.launchedAtMs.kind === "some" ? row.launchedAtMs.value : nominal;
    returns[`${windowHours}h`] = {
      ...change,
      context: context(change.context),
      value: {
        amount: decimal(change.value.amount),
        unit: "percentage-points",
        windowHours,
        coverage,
        interval: endMs > startMs ? some({ startMs, endMs, coverage }) : none(),
        currency: "USD",
        basis: "market-price",
        valuationMethod,
      },
    };
  }
  if (stock && returns["24h"].status === "unavailable") {
    returns["24h"] = map(row.change, (value) => ({
      amount: decimal(value.amount),
      unit: value.unit,
      windowHours: 24 as const,
      coverage: value.interval.coverage,
      interval: some(value.interval),
      currency: "USD" as const,
      basis: "market-price" as const,
      valuationMethod,
    }));
  }
  const result: AssetRow = {
    identity: row.identity,
    execution,
    classification: stock ? "stock-token" : "token",
    metadata: {
      name: row.name,
      symbol: row.symbol.slice(0, 64),
      image: row.logoUrl,
      createdAtMs: row.launchedAtMs,
      creator: row.creator.kind === "some" ? some({ address: row.creator.value, role: "provider-reported" }) : none(),
    },
    provenance: row.provenance,
    valuation: {
      primary: map(row.price, (value) => ({
        amount: decimal(value.amount),
        currency: "USD" as const,
        basis: "market-price" as const,
        valuationMethod,
      })),
      alternatives: [],
    },
    returns,
    supplyValue: normalizeSupplyValue(row),
    volume24h: map(row.volume, (value) => ({
      amount: decimal(value.amount),
      currency: "USD" as const,
      interval: value.interval,
      venues: stock ? ["Aerodrome CL10"] : row.provenance,
    })),
    holders: missing(),
    capabilities: { status: "unverified", deploymentId },
    extension: { kind: "none" },
  };
  return assetRowSchema.parse(observedAtMs === undefined ? result : qualifyFreshness(result, observedAtMs));
}
// Registry and issuer metadata take precedence over launch listings for the same contract.
const priority = { fusion: 0, stocks: 1, clanker: 2 };
/** Registry identity wins; every field retains the context of the selected observation. */
export function mergeAssets(rows: AssetRow[]): AssetRow[] {
  const merged = new Map<string, AssetRow>();
  const ordered = [...rows].sort(
    (a, b) => Math.min(...a.provenance.map((s) => priority[s])) - Math.min(...b.provenance.map((s) => priority[s])),
  );
  const choose = <
    T extends {
      status: string;
      value?: unknown;
      context?: { measuredAtMs: { kind: "some"; value: number } | { kind: "none" }; fetchedAtMs: number };
    },
  >(
    a: T,
    b: T,
  ): T => {
    if (!a.context) return b.context ? b : a;
    if (!b.context) return a;
    const coverage = (metric: T): unknown => {
      const value = metric.value;
      if (!value || typeof value !== "object") return undefined;
      if ("coverage" in value) return value.coverage;
      if ("interval" in value && value.interval && typeof value.interval === "object" && "coverage" in value.interval)
        return value.interval.coverage;
      return undefined;
    };
    if (coverage(a) === "complete" && coverage(b) === "partial") return a;
    if (coverage(b) === "complete" && coverage(a) === "partial") return b;
    if (a.status !== b.status) return a.status === "available" ? a : b;
    const time = (context: NonNullable<T["context"]>) =>
      context.measuredAtMs.kind === "some" ? context.measuredAtMs.value : context.fetchedAtMs;
    return time(b.context) > time(a.context) ? b : a;
  };
  for (const row of ordered) {
    const key = `${row.identity.chainId}:${row.identity.address.toLowerCase()}`,
      previous = merged.get(key);
    if (!previous) {
      merged.set(key, row);
      continue;
    }
    // Never combine a curated pool's price with returns or volume from another provider.
    if (previous.classification === "stock-token" && row.classification !== "stock-token") {
      merged.set(key, { ...previous, provenance: [...new Set([...previous.provenance, ...row.provenance])] });
      continue;
    }
    // Fusion NAV and associated returns must stay paired. External market prices remain alternatives.
    const fusion = previous.classification === "fusion-portfolio";
    merged.set(key, {
      ...previous,
      provenance: [...new Set([...previous.provenance, ...row.provenance])],
      classification: fusion
        ? "fusion-portfolio"
        : row.classification === "stock-token"
          ? "stock-token"
          : previous.classification,
      valuation: fusion
        ? {
            ...previous.valuation,
            alternatives: [...previous.valuation.alternatives, row.valuation.primary].slice(0, 4),
          }
        : { primary: choose(previous.valuation.primary, row.valuation.primary), alternatives: [] },
      returns: fusion
        ? previous.returns
        : {
            "1h": choose(previous.returns["1h"], row.returns["1h"]),
            "4h": choose(previous.returns["4h"], row.returns["4h"]),
            "12h": choose(previous.returns["12h"], row.returns["12h"]),
            "24h": choose(previous.returns["24h"], row.returns["24h"]),
          },
      supplyValue: fusion ? previous.supplyValue : choose(previous.supplyValue, row.supplyValue),
      volume24h: choose(previous.volume24h, row.volume24h),
      holders: choose(previous.holders, row.holders),
    });
  }
  return [...merged.values()];
}

/** Staleness is evaluated at materialization, without changing any source timestamps. */
export function qualifyFreshness(row: AssetRow, now: number, fusionFreshMs = 30_000): AssetRow {
  function qualify<
    T extends {
      status: string;
      context?: {
        source: string;
        fetchedAtMs: number;
        measuredAtMs: { kind: "some"; value: number } | { kind: "none" };
      };
    },
  >(metric: T): T {
    if (metric.status !== "available" || !metric.context) return metric;
    const time =
      metric.context.measuredAtMs.kind === "some" ? metric.context.measuredAtMs.value : metric.context.fetchedAtMs;
    const staleSinceMs = time + (metric.context.source === "fusion" ? fusionFreshMs : 60_000);
    return now > staleSinceMs ? { ...metric, status: "stale", staleSinceMs } : metric;
  }
  return {
    ...row,
    valuation: { primary: qualify(row.valuation.primary), alternatives: row.valuation.alternatives.map(qualify) },
    returns: {
      "1h": qualify(row.returns["1h"]),
      "4h": qualify(row.returns["4h"]),
      "12h": qualify(row.returns["12h"]),
      "24h": qualify(row.returns["24h"]),
    },
    supplyValue: qualify(row.supplyValue),
    volume24h: qualify(row.volume24h),
    holders: row.holders,
    extension:
      row.extension.kind === "none"
        ? row.extension
        : {
            ...row.extension,
            backing: qualify(row.extension.backing),
            backingChange7d: qualify(row.extension.backingChange7d),
            ...(row.extension.history && {
              history: {
                ...row.extension.history,
                return7d: qualify(row.extension.history.return7d),
                sinceLaunch: qualify(row.extension.history.sinceLaunch),
              },
            }),
          },
  };
}

/** Outage fallback preserves the actual observation context and marks its availability stale. */
export function markStale(row: AssetRow, staleSinceMs: number): AssetRow {
  const stale = <T extends { status: string }>(metric: T): T =>
    metric.status === "available" ? { ...metric, status: "stale", staleSinceMs } : metric;
  return {
    ...row,
    valuation: { primary: stale(row.valuation.primary), alternatives: row.valuation.alternatives.map(stale) },
    returns: {
      "1h": stale(row.returns["1h"]),
      "4h": stale(row.returns["4h"]),
      "12h": stale(row.returns["12h"]),
      "24h": stale(row.returns["24h"]),
    },
    supplyValue: stale(row.supplyValue),
    volume24h: stale(row.volume24h),
    holders: stale(row.holders),
    extension:
      row.extension.kind === "none"
        ? row.extension
        : {
            ...row.extension,
            backing: stale(row.extension.backing),
            backingChange7d: stale(row.extension.backingChange7d),
            ...(row.extension.history && {
              history: {
                ...row.extension.history,
                return7d: stale(row.extension.history.return7d),
                sinceLaunch: stale(row.extension.history.sinceLaunch),
              },
            }),
          },
  };
}

/** Registration timestamps cannot extend the lifetime of independently fetched marks. */
export function expireFusionObservations(row: AssetRow, now: number, retentionMs: number): AssetRow {
  function expire<T extends { status: string; context?: { source: string; fetchedAtMs: number } }>(
    metric: T,
  ): T | ReturnType<typeof missing> {
    return (metric.status === "available" || metric.status === "stale") &&
      metric.context?.source === "fusion" &&
      now - metric.context.fetchedAtMs > retentionMs
      ? missing("upstream-failure")
      : metric;
  }
  return {
    ...row,
    valuation: { primary: expire(row.valuation.primary), alternatives: row.valuation.alternatives.map(expire) },
    returns: {
      "1h": expire(row.returns["1h"]),
      "4h": expire(row.returns["4h"]),
      "12h": expire(row.returns["12h"]),
      "24h": expire(row.returns["24h"]),
    },
    supplyValue: expire(row.supplyValue),
    volume24h: expire(row.volume24h),
    holders: expire(row.holders),
    extension:
      row.extension.kind === "none"
        ? row.extension
        : {
            ...row.extension,
            backing: expire(row.extension.backing),
            backingChange7d: expire(row.extension.backingChange7d),
            ...(row.extension.history && {
              history: {
                ...row.extension.history,
                return7d: expire(row.extension.history.return7d),
                sinceLaunch: expire(row.extension.history.sinceLaunch),
              },
            }),
          },
  };
}
