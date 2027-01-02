import { z } from "zod";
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

const sample = z.object({ tokens: trendingTokens, fetched_at: z.date() });
export type RankedToken = TrendingToken & { fetchedAtMs: number };

/** Read the stored ranking without a provider request. A missing or expired
 * sample contributes no tokens. A feed record never establishes eligibility. */
export async function currentTrending(store: Store, db: PoolClient): Promise<Outcome<readonly RankedToken[]>> {
  const result = await db.query(
    `SELECT tokens,fetched_at FROM chain_ops.clanker_trending WHERE scope_id=$1 AND generation_id=$2
     AND fetched_at BETWEEN now()-interval '5 minutes' AND now()`,
    [store.scopeId, store.generationId],
  );
  if (!result.rows.length) return ok([]);
  const feed = sample.safeParse(result.rows[0]);
  if (!feed.success) return err({ code: "INVALID_PAGE" });
  const fetchedAtMs = feed.data.fetched_at.getTime();
  return ok(feed.data.tokens.map((token) => ({ ...token, fetchedAtMs })));
}
