import type { AssetInfo, IndexState } from "../core";
import type { Ui } from "./context";

export function assetName(ui: Ui, asset?: AssetInfo) {
  if (!asset) return "—";
  return asset.nameKey ? ui.t(asset.nameKey) : asset.symbol;
}

export function indexName(ui: Ui, index: Pick<IndexState, "name" | "nameKey">) {
  return index.nameKey ? ui.t(index.nameKey) : index.name;
}
