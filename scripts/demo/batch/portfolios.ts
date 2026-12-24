import assert from "node:assert/strict";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import { demoPortfolio } from "../../../frontend/src/fusion/live/demoPopulation";
import { activity } from "../curated/collection";
import type { Basket, Pick, Recipe } from "../curated/recipes";
import { dependencies } from "../curated/stages";
import { indexedSlot, showcase } from "../showcase";
import type { Portfolio } from "./graph";

/** Demo wallet that launches the originals. Each curated recipe names its own creator. */
export const ORIGINAL_CREATOR = 2;

/** An original slot in the curated vocabulary, so both kinds of portfolio lock the same pools. */
function original(index: number, count: number): Basket {
  const symbolOf = (slot: number) => demoPortfolio(slot, count, "").form.symbol;
  const planned = showcase.baskets.at(index)?.picks.map(([symbol, weight]) => ({ symbol, weight })) ??
    indexedSlot(index, count).form.picks.map(pick => {
      const stock = stocks.pools.find(pool => pool.address.toLowerCase() === pick.asset.toLowerCase());
      assert(stock, "Unknown stock in original slot " + index);
      return { symbol: stock.symbol, weight: pick.weight };
    });
  const earlier = new Set(Array.from({ length: index }, (_, slot) => symbolOf(slot)));
  const picks = planned.map(({ symbol, weight }): Pick => {
    const bps = Number(weight) * 100;
    if (symbol === "AX1") return { kind: "clanker", key: symbol, bps };
    if (stocks.pools.some(pool => pool.symbol === symbol)) return { kind: "stock", key: symbol, bps };
    assert(earlier.has(symbol), "Unknown asset " + symbol + " in original slot " + index);
    return { kind: "child", key: symbol, bps };
  });
  return { key: symbolOf(index), picks };
}

/** The originals and the curated recipes of one batch, ready for one shared schedule. */
export function batchPortfolios(originals: number, recipes: readonly Recipe[]): Portfolio[] {
  const slots = Array.from({ length: originals }, (_, index) => original(index, originals));
  const describe = (row: Basket, rows: readonly Basket[]) => ({
    key: row.key,
    locks: dependencies(row, rows),
    children: row.picks.flatMap(pick => pick.kind === "child" ? [pick.key] : []),
  });
  return [
    ...slots.map(row => ({ ...describe(row, slots), creator: ORIGINAL_CREATOR, purchases: [{ key: "buy" }], exit: false })),
    ...recipes.map(row => ({ ...describe(row, recipes), creator: row.creator, ...activity(row.id) })),
  ];
}
