import type { CatalogRow } from "@fusion/catalog-contracts";
import type { AssetInfo } from "../core";

/** Picker migration shape: missing 24h return is absent, never a fabricated zero. */
export type CatalogPickerAsset = AssetInfo & { catalogRow: CatalogRow };
export function catalogRowToAsset(row: CatalogRow): CatalogPickerAsset {
  const stock = row.provenance.includes("stocks");
  const change =
    row.change.status === "available" &&
    row.change.value.interval.coverage === "complete" &&
    row.change.value.interval.endMs - row.change.value.interval.startMs === 86_400_000
      ? row.change.value.amount
      : undefined;
  const valuation = row.supplyValueUsd;
  const catalogMetrics =
    valuation.status === "available" && valuation.context.source !== "stocks"
      ? {
          source: valuation.context.source,
          observedAt: valuation.context.fetchedAtMs,
          ...(valuation.context.measuredAtMs.kind === "some"
            ? { marketUpdatedAt: valuation.context.measuredAtMs.value }
            : {}),
          supplyValueUsd: valuation.value.amount,
        }
      : undefined;
  return {
    address: `0x${row.identity.address.slice(2)}`,
    chainId: row.identity.chainId,
    catalogChainId: row.identity.chainId,
    name: row.name,
    symbol: row.symbol,
    nameKey: "",
    group: stock ? "stock" : "graduate",
    category: stock ? "stock" : "unknown",
    pool: null,
    sources: row.provenance,
    capability: { inKind: "unknown", quote: "unknown" },
    ...(catalogMetrics ? { catalogMetrics } : {}),
    ...(row.logoUrl.kind === "some" ? { logoURI: row.logoUrl.value } : {}),
    ...(change !== undefined ? { change } : {}),
    trending: {
      ...(row.creator.kind === "some" ? { creator: row.creator.value } : {}),
      ...(row.launchedAtMs.kind === "some" ? { createdAt: new Date(row.launchedAtMs.value).toISOString() } : {}),
      ...(change !== undefined ? { changes: [null, null, null, change] } : {}),
    },
    catalogRow: row,
  };
}
