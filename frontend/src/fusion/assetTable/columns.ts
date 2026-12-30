import type { AssetLoadQuery } from "@fusion/catalog-contracts";

/** A Fusion share is priced from its backing, so Discover shows the backing and not the equal supply value.
 * Fusion portfolios have no 24h series yet. The picker keeps provider observations in those columns.
 * Identity includes type and source. Selection, Quick Buy and favorites are separate controls. */
const COLUMNS = {
  discover: ["asset", "unitValue", "backing"],
  picker: ["asset", "unitValue", "return24h", "volume24h", "supplyValue"],
} as const satisfies Record<AssetLoadQuery["view"], readonly string[]>;

type AssetColumn = (typeof COLUMNS)[AssetLoadQuery["view"]][number];
export type MetricColumn = Exclude<AssetColumn, "asset">;
export const assetColumns = (view: AssetLoadQuery["view"]): readonly AssetColumn[] => COLUMNS[view];
export const metricColumns = (view: AssetLoadQuery["view"]): readonly MetricColumn[] =>
  assetColumns(view).filter((column): column is MetricColumn => column !== "asset");

/** i18n key of a column heading. */
export const columnLabelKey = (column: AssetColumn): string => `table.col.${column}`;
