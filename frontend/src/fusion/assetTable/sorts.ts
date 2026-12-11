import type { AssetLoadQuery } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";

export type AssetSort = AssetLoadQuery["sort"];
export const DEFAULT_ASSET_SORT: AssetSort = "interleaved-discovery";

/** Orders the server advertised for this snapshot. Before the first snapshot only the requested order is offered. */
export function supportedSorts(data: AssetDataValue, current: AssetSort): AssetSort[] {
  return data.snapshot.kind === "some" ? data.snapshot.value.capabilities.supportedSorts : [current];
}
