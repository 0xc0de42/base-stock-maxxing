import { assertNever, type AssetLoadQuery } from "@fusion/catalog-contracts";

/** Data columns shared by H0 (Discover) and L2 (the basket picker), in their required order. The asset
 * column carries type/source beside the identity; creator and date stay in row details.
 * View-specific controls (selection, Quick Buy, favorites) are rendered outside this list. */
export const COMMON_ASSET_COLUMNS = ["asset", "unitValue", "return24h", "volume24h", "supplyValue"] as const;

/** Portfolio column that only Discover appends. L2 never renders it, including on Fusion rows. */
export const VAULT_ASSET_COLUMNS = ["backing"] as const;

export type CommonAssetColumn = (typeof COMMON_ASSET_COLUMNS)[number];
export type VaultAssetColumn = (typeof VAULT_ASSET_COLUMNS)[number];
export type AssetColumn = CommonAssetColumn | VaultAssetColumn;
export type MetricColumn = Exclude<AssetColumn, "asset">;
export const metricColumns = (view: AssetLoadQuery["view"]): readonly MetricColumn[] =>
  assetColumns(view).filter((column): column is MetricColumn => column !== "asset");

export function assetColumns(view: AssetLoadQuery["view"]): readonly AssetColumn[] {
  switch (view) {
    case "discover":
      return [...COMMON_ASSET_COLUMNS, ...VAULT_ASSET_COLUMNS];
    case "picker":
      return COMMON_ASSET_COLUMNS;
    default:
      return assertNever(view);
  }
}

/** i18n key of a column heading. */
export const columnLabelKey = (column: AssetColumn): string => `table.col.${column}`;
