import { type AssetRow, type CatalogRow } from "@fusion/catalog-contracts";
import type { AssetInfo } from "../core";

/** Identity and classification only. Prices, returns, volumes and pool statistics from drafts,
 * the registry or operator configuration never stand in for catalog observations, and a unified
 * asset row's observations are never retained in selection metadata or saved drafts. */
export function pickerMetadata({
  change,
  price,
  marketCap,
  statsUnit,
  statsBlock,
  catalogMetrics,
  catalogRow,
  assetRow,
  trending,
  ...metadata
}: AssetInfo & { catalogRow?: CatalogRow; assetRow?: AssetRow }): AssetInfo {
  return trending
    ? { ...metadata, trending: { creator: trending.creator, createdAt: trending.createdAt, pair: trending.pair } }
    : metadata;
}
