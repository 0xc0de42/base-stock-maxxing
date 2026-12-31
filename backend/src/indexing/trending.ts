import { err, ok, trendingTokens, type TrendingToken } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import type { Store } from "./database.js";
import type { Outcome } from "./model.js";

/** Put observed tokens first in feed order. Everything else keeps its order. */
export function rankListed(listed: readonly string[], feed: readonly TrendingToken[]): string[] {
  const remaining = new Map(listed.map((address) => [address.toLowerCase(), address]));
  const ranked: string[] = [];
  for (const { address } of feed) {
    const token = remaining.get(address);
    if (token === undefined) continue;
    remaining.delete(address);
    ranked.push(token);
  }
  return [...ranked, ...remaining.values()];
}

/** Read the stored ranking without a provider request. A missing or expired
 * sample contributes no tokens. A feed record never establishes eligibility. */
export async function currentTrending(store: Store, db: PoolClient): Promise<Outcome<readonly TrendingToken[]>> {
  const result = await db.query<{ tokens: unknown }>(
    `SELECT tokens FROM chain_ops.clanker_trending WHERE scope_id=$1 AND generation_id=$2
     AND fetched_at BETWEEN now()-interval '5 minutes' AND now()`,
    [store.scopeId, store.generationId],
  );
  if (!result.rows.length) return ok([]);
  const feed = trendingTokens.safeParse(result.rows[0].tokens);
  return feed.success ? ok(feed.data) : err({ code: "INVALID_PAGE" });
}
