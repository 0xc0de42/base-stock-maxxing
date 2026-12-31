import { ok, trendingTokens } from "@fusion/catalog-contracts";
import { transaction, type Store } from "./database.js";

/** The feed may reorder eligible contracts. It never supplies membership or metadata. */
export function rankEligible(eligible: readonly string[], observation: unknown): string[] {
  const remaining = new Map(eligible.map((address) => [address.toLowerCase(), address]));
  const feed = trendingTokens.safeParse(observation);
  const ranked: string[] = [];
  if (feed.success) {
    for (const { address } of feed.data) {
      const token = remaining.get(address);
      if (token === undefined) continue;
      remaining.delete(address);
      ranked.push(token);
    }
  }
  return [...ranked, ...remaining.values()];
}

export async function rankedLaunches(store: Store, eligible: string[]): Promise<string[]> {
  const sample = await transaction(store, async (db) => {
    const result = await db.query<{ tokens: unknown }>(
      `SELECT tokens FROM chain_ops.clanker_trending WHERE scope_id=$1 AND generation_id=$2
       AND fetched_at BETWEEN now()-interval '5 minutes' AND now()`,
      [store.scopeId, store.generationId],
    );
    return ok(rankEligible(eligible, result.rows[0]?.tokens));
  });
  return sample.kind === "ok" ? sample.value : eligible;
}
