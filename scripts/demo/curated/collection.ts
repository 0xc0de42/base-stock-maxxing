import { err, ok, type Result } from "@fusion/catalog-contracts";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { clanker, creators, recipes, type Basket, type Pick, type Recipe } from "./recipes";
import { curatedIdentity, type Naming } from "../batch/naming";

export function asset(pick: Pick, children: ReadonlyMap<string, Address>) {
  switch (pick.kind) {
    case "stock": return stocks.pools.find(pool => pool.symbol === pick.key)?.address;
    case "clanker": return clanker[pick.key];
    case "child": return children.get(pick.key);
  }
}

const fresh: Naming = { kind: "fresh" };

/** Fresh presets mint `FC<key>`; a release batch mints `D<sha4><serial>` named `… · r<sha7>`. */
export function identity(recipe: Recipe, naming: Naming = fresh): { name: string; symbol: string; description: string } {
  const named = curatedIdentity(naming, recipe.id,
    { name: "FC " + creators[recipe.creator] + " · " + recipe.title, symbol: "FC" + recipe.key });
  // releaseNaming bounds the serial range for the 36 recipe ids.
  if (named.kind === "error") throw new Error(named.error);
  const label = (pick: Pick): string => {
    if (pick.kind !== "child") return pick.key;
    const child = naming.kind === "release" ? recipes.find(row => row.key === pick.key) : undefined;
    return child ? identity(child, naming).symbol : "FC" + pick.key;
  };
  const weights = recipe.picks.map(p => label(p) + " " + p.bps / 100 + "%");
  return { ...named.value, description: "Fusion Curated · Static launch weights · " + weights.join(", ") };
}

export function activity(id: number) {
  const traders = [12, 17, 18];
  const buyer = traders[(id - 1) % 3];
  const purchases = [{ key: "buy", buyer, budget: 1 + (id - 1) % 5 }];
  if (id % 4 === 0) purchases.push({ key: "repeat", buyer, budget: 2 });
  if (id % 3 === 0) purchases.push({ key: "second", buyer: traders[id % 3], budget: 3 });
  return { purchases, exit: id % 5 === 0 || id === 36 };
}

export const nested = (basket: Basket) => basket.picks.some(p => p.kind === "child");
export function collection(input: Recipe[]): Result<Recipe[], { key: string; reason: string }> {
  const ids = new Set<number>(), names = new Set<string>(), symbols = new Set<string>();
  const children = new Map<string, Address>();
  for (const row of input) {
    const fail = (reason: string) => err({ key: row.key, reason });
    const { name, symbol } = identity(row);
    const normalized = name.normalize("NFKC").toLowerCase();
    if (!Number.isSafeInteger(row.id) || row.id < 1 || ids.has(row.id) || names.has(normalized) || symbols.has(symbol))
      return fail("DUPLICATE_IDENTITY");
    if (!creators[row.creator] || !row.title.trim() || row.title.trim() !== row.title || /^FC\s/i.test(row.title) ||
        !/^(?!FC)[A-Z0-9]+$/.test(row.key) || name.length > 50 || Buffer.byteLength(name) > 100 || symbol.length > 25)
      return fail("INVALID_IDENTITY");
    ids.add(row.id);
    names.add(normalized);
    symbols.add(symbol);
    if (!row.picks.length || row.picks.length > 10 || row.picks.some(p => !Number.isInteger(p.bps) || p.bps <= 0)
        || row.picks.reduce((sum, p) => sum + p.bps, 0) !== 10_000) return fail("INVALID_WEIGHTS");
    let legs = 0;
    const seen = new Set<string>();
    for (const pick of row.picks) {
      const child = input.find(r => r.key === pick.key);
      if (pick.kind === "child" && (!child || nested(child))) return fail("INVALID_CHILD");
      const key = pick.kind === "child" ? "+" + pick.key : asset(pick, children)?.toLowerCase();
      if (!key || seen.has(key)) return fail("INVALID_ASSET");
      seen.add(key);
      legs += pick.kind === "child" && child ? child.picks.length : 1;
    }
    if (legs > 20) return fail("TOO_MANY_LEGS");
  }
  return ok([...input].sort((a, b) => Number(nested(a)) - Number(nested(b)) || a.id - b.id));
}

export function resolvePicks(row: Recipe, children: ReadonlyMap<string, Address>) {
  const picks = [];
  const seen = new Set<string>();
  for (const item of row.picks) {
    const raw = asset(item, children);
    if (!raw) return err({ code: "MISSING_ASSET", key: item.key });
    const address = asAddress(raw);
    if (seen.has(address)) return err({ code: "DUPLICATE_ASSET", key: item.key });
    seen.add(address);
    picks.push({ address, weight: String(item.bps / 100) });
  }
  return ok(picks);
}
