import type { AssetInfo } from "../core";
import type { Ui } from "./context";

export function assetName(ui: Ui, asset?: AssetInfo) {
  if (!asset) return "—";
  return asset.nameKey ? ui.t(asset.nameKey) : asset.symbol;
}
