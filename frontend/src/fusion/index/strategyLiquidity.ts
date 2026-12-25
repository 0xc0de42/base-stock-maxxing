import { err, ok, type Result } from "@fusion/catalog-contracts";
import { poolIdOf } from "../live/valuation";
import type { IndexRoute } from "./types";

type Leg = { route: IndexRoute; amount: bigint };
type LiquidityFailure = { code: "SHARED_LIQUIDITY"; message: string };
const sharedLiquidity: LiquidityFailure = {
  code: "SHARED_LIQUIDITY",
  message: "This basket reuses a liquidity pool. Its fees cannot be reviewed reliably.",
};

function pools(route: IndexRoute): string[] {
  switch (route.kind) {
    case "index":
      return []; // Count the child's underlying swaps instead.
    case "aerodrome":
      return [`aero:${route.pool.toLowerCase()}`];
    case "v4":
      return route.pools.map((key) => `v4:${poolIdOf(key)}`);
    case "v3":
      return route.fees.map((fee, i) => {
        const pair = [route.tokens[i].toLowerCase(), route.tokens[i + 1].toLowerCase()].sort();
        return `v3:${pair[0]}:${pair[1]}:${fee}`;
      });
  }
}

/** A successful creation preview cannot establish that independent follow-up
 * quotes are safe. Apply the same check to the full draft before approval. */
export function checkStrategyLiquidity(
  parent: readonly Leg[],
  children: readonly Leg[],
  kind: "create" | "deposit" | "redeem",
): Result<void, LiquidityFailure> {
  const seen = new Set<string>();
  for (const { route, amount } of [...parent, ...children]) {
    if (kind === "redeem" && amount === 0n) continue;
    for (const pool of pools(route)) {
      if (seen.has(pool)) return err(sharedLiquidity);
      seen.add(pool);
    }
  }
  return ok(undefined);
}
