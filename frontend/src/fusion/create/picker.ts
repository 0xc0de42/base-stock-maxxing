import { Activity, ArrowDownUp, Landmark } from "lucide-react";
import { assertNever, none, type AssetRow, type CatalogQuery, type CatalogRow } from "@fusion/catalog-contracts";
import { catalogRowToAsset, type CatalogPickerAsset } from "../catalog/projection";
import { sourcesForScope, type PickerScope } from "../catalog/selection";
import type { AssetInfo, Group } from "../core";
import { CLANKER_PAGE_SIZE } from "../useClankerAssets";

export const PICKER_PAGE = CLANKER_PAGE_SIZE;

export const PICK_SORT_ICONS: Record<"cap" | "change" | "name", typeof Landmark> = {
  cap: Landmark,
  change: Activity,
  name: ArrowDownUp,
};

export const NO_PICK_FILTERS = {
  groups: [] as Group[],
  eligibleOnly: false,
  minCap: 0,
  gainers: false,
};

/** Rows per catalog request; one request per page, matching the server default. */
const CATALOG_PAGE_SIZE = 20;
/** Typing pause before a search is sent, so a typed query issues one request per page. */
export const CATALOG_SEARCH_DELAY_MS = 250;
const BASE_CHAIN_ID = 8453;
const LOCAL_CHAIN_ID = 31337;

/** Scopes backed by the public catalog. Selected and Fusion list local rows only. */
export type CatalogPickerScope = Exclude<PickerScope, "selected" | "fusion">;
export function isCatalogScope(scope: PickerScope): scope is CatalogPickerScope {
  return sourcesForScope(scope).length > 0;
}

/** Trending is blended discovery; the other catalog scopes list the newest launches first. */
export function pickerCatalogQuery(scope: CatalogPickerScope, search: string): CatalogQuery {
  return {
    search: search.trim(),
    sources: sourcesForScope(scope),
    sort: scope === "trending" ? "interleaved-discovery" : "newest",
    pageSize: CATALOG_PAGE_SIZE,
    cursor: none(),
  };
}

/** Projects a catalog row for the picker. A fork execution context keeps the fork's own chain.
 * Showing a Base source-chain row under chain 31337 while the wallet is on that local chain is legacy
 * local display/selection compatibility only: it is not fork attestation and grants no execution
 * authority. The catalog chain identity (`catalogChainId`) and the row's execution context stay as
 * reported by the catalog, and capabilities stay unverified for launch review. */
export function pickerCatalogAsset(row: CatalogRow, liveChainId: number | undefined): CatalogPickerAsset {
  const asset = catalogRowToAsset(row);
  switch (row.execution.kind) {
    case "fork":
      return { ...asset, chainId: row.execution.chainId };
    case "source-chain":
      return liveChainId === LOCAL_CHAIN_ID && row.identity.chainId === BASE_CHAIN_ID
        ? { ...asset, chainId: LOCAL_CHAIN_ID } : asset;
    default:
      return assertNever(row.execution);
  }
}

/** Identity and classification only. Prices, returns, volumes and pool statistics from drafts,
 * the registry or operator configuration never stand in for catalog observations, and a unified
 * asset row's observations are never retained in selection metadata or saved drafts. */
export function pickerMetadata({ change, price, marketCap, statsUnit, statsBlock, catalogMetrics, catalogRow, assetRow, trending, ...metadata }:
  AssetInfo & { catalogRow?: CatalogRow; assetRow?: AssetRow }): AssetInfo {
  return trending
    ? { ...metadata, trending: { creator: trending.creator, createdAt: trending.createdAt, pair: trending.pair } }
    : metadata;
}
