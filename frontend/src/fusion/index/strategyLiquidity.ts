import { err, ok, type Result } from "@fusion/catalog-contracts";
import { poolIdOf } from "../live/valuation";
import type { IndexRoute } from "./types";

type Leg = { route: IndexRoute; amount: bigint };
type LiquidityFailure = { code: "SHARED_LIQUIDITY"; message: string };
const sharedLiquidity: LiquidityFailure = {
  code: "SHARED_LIQUIDITY",
  message: "This basket reuses a liquidity pool. Its fees cannot be reviewed reliably.",
};

function pools({ route, amount }: Leg): string[] {
  if (amount === 0n) return []; // Redemptions skip legs rounded down to zero.
  switch (route.kind) {
    case "index": return []; // Count the child's underlying swaps instead.
    case "aerodrome": return [`aero:${route.pool.toLowerCase()}`];
    case "v4": return route.pools.map(key => `v4:${poolIdOf(key)}`);
    case "v3": return route.fees.map((fee, i) => {
      const pair = [route.tokens[i].toLowerCase(), route.tokens[i + 1].toLowerCase()].sort();
      return `v3:${pair[0]}:${pair[1]}:${fee}`;
    });
  }
}

/** Only creation simulates the parent's exact debit before review. Child fees and
 * trade amounts always rely on independent quotes against the same pool state. */
export function checkStrategyLiquidity(parent: readonly Leg[], children: readonly Leg[],
  kind: "create" | "deposit" | "redeem"): Result<void, LiquidityFailure> {
  const direct = parent.flatMap(pools);
  const seen = new Set(direct);
  if (kind !== "create" && seen.size !== direct.length) return err(sharedLiquidity);
  for (const pool of children.flatMap(pools)) {
    if (seen.has(pool)) return err(sharedLiquidity);
    seen.add(pool);
  }
  return ok(undefined);
}
