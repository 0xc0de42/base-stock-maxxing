import { assertNever, type AssetLoadQuery } from "@fusion/catalog-contracts";

/** Data columns shared by H0 (Discover) and L2 (the basket picker), in their required order.
 * View-specific controls (selection, Quick Buy, favorites) are rendered outside this list. */
export const COMMON_ASSET_COLUMNS = ["asset", "type", "unitValue", "return1h", "return4h", "return12h", "return24h", "supplyValue", "volume24h", "holders"] as const;

/** Portfolio columns that only Discover appends. L2 never renders them, including on Fusion rows. */
export const VAULT_ASSET_COLUMNS = ["backing", "backing7d"] as const;

export type CommonAssetColumn = (typeof COMMON_ASSET_COLUMNS)[number];
export type VaultAssetColumn = (typeof VAULT_ASSET_COLUMNS)[number];
export type AssetColumn = CommonAssetColumn | VaultAssetColumn;

export const RETURN_COLUMNS = ["return1h", "return4h", "return12h", "return24h"] as const;
export type ReturnColumn = (typeof RETURN_COLUMNS)[number];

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
