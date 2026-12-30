import { demoPortfolio } from "./portfolio";
import { asAddress } from "../../frontend/src/fusion/live/units";
import type { Address } from "../../frontend/src/fusion/live/types";
import { originalStocks } from "./original-stocks";

export const showcase = {
  version: "indexed-showcase-v3",
  baskets: [
    { name: "Chipmakers", picks: [["NVDAc", "60"], ["AMDc", "40"]] },
    { name: "Big Tech", picks: [["AAPLc", "70"], ["MSFTc", "30"]] },
    { name: "Tech Basket of Baskets", picks: [["D0001", "50"], ["D0002", "50"]] },
  ],
} as const;
export const recovery = "Journal does not match this fork/scenario. Keep the checkpoint and use its matching revision or run FORK_MODE=fresh npm run demo:preset to archive it and seed a new fork.";

export function indexedSlot(index: number, history: number, children?: ReadonlyMap<string, Address>) {
  const slot = demoPortfolio(index, history);
  const basket = showcase.baskets[index];
  if (children && basket) {
    slot.form.name = basket.name;
    slot.form.picks = basket.picks.map(([symbol, weight]) => {
      const address = originalStocks.find(pool => pool.symbol === symbol)?.address ?? children.get(symbol);
      if (!address) throw new Error(`${basket.name} blocked: missing confirmed ${symbol}.`);
      return { asset: asAddress(address), weight };
    });
  } else {
    slot.form.picks = slot.form.picks.map((pick, offset) => ({
      ...pick, asset: asAddress(originalStocks[(index + offset) % originalStocks.length].address),
    }));
  }
  return slot;
}
