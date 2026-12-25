export type PickerScope = "all" | "selected" | "clanker" | "stocks" | "trending" | "fusion";
export const UNIFIED_PICK_SCOPES = [
  "all",
  "selected",
  "trending",
  "clanker",
  "stocks",
  "fusion",
] as const satisfies readonly PickerScope[];

export type AssetSortKey = "token" | "creator" | "created" | "1h" | "4h" | "12h" | "24h" | "volume" | "mcap";
export type AssetSort = { key: AssetSortKey; dir: "asc" | "desc" } | null;
