import type { PickerScope } from "../catalog/selection";
import { assetDestinationSort, type AssetLoadQuery } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";

export type AssetSort = AssetLoadQuery["sort"];

export function pickerDefaultSort(scope: PickerScope): AssetSort {
  // Selected follows the draft. The hidden lookup query uses the All defaults.
  return assetDestinationSort(scope === "selected" ? "all" : scope);
}

/** Discover lists Fusion portfolios only, so a blended discovery order has nothing to blend.
 * Its market list, section 01 and the ticker share this default. */
export const DISCOVER_DEFAULT_SORT = assetDestinationSort("discover");
const DISCOVER_SORTS: ReadonlySet<AssetSort> = new Set<AssetSort>(["newest", "name"]);

/** Orders the server advertised for this snapshot. Before the first snapshot only the requested order is offered. */
export function supportedSorts(data: AssetDataValue, current: AssetSort): AssetSort[] {
  return data.snapshot.kind === "some" ? data.snapshot.value.capabilities.supportedSorts : [current];
}

/** Discover offers Newest and A–Z only, of the orders the server advertised. */
export function discoverSorts(data: AssetDataValue, current: AssetSort): AssetSort[] {
  return supportedSorts(data, current).filter((sort) => DISCOVER_SORTS.has(sort));
}

/** Both menus expose the same server-supported subset. */
export const pickerSorts = discoverSorts;
