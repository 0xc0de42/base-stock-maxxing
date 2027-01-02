import { err, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { BlockRef } from "../../../packages/fusion-read/src/types.js";
import {
  performanceSummarySchema,
  summarizePerformance,
  type PerformanceSummary,
  type TimedSample,
} from "../assets/basketPerformance.js";
import { transaction, type Store } from "./database.js";
import { readSamples } from "./marks.js";
import { address, uint, type Outcome, type Scope } from "./model.js";

const batchSize = 128;
const launch = z.object({
  vault: address,
  factory: address,
  launch_block: uint.transform(Number).pipe(z.int().nonnegative()),
  initial_shares: uint,
  isolated: z.boolean(),
});

const matches = `
  s.scope_id=p.scope_id AND s.vault=p.vault AND s.generation_id=p.generation_id
  AND s.factory=p.factory AND s.launch_block=p.launch_block
  AND s.initial_shares=p.initial_shares AND s.isolated=p.isolated
  AND s.block_number=$3 AND s.block_hash=$4 AND s.block_timestamp=$5
  AND s.performance IS NOT NULL`;

function parameters(scope: Scope, block: BlockRef) {
  return [scope.scopeId, scope.generationId, block.number, block.hash, block.timestamp];
}

/** Only the worker writes summaries. Each pass checks the current generation
 * and publishes at most one batch under the snapshot used for canonical marks.
 * A concurrent import invalidates the same row, forcing a retry on conflict. */
export function refreshCatalogSummary(store: Store, block: BlockRef): Promise<Outcome<number>> {
  return transaction(store, async (db) => {
    const key = parameters(store, block);
    const pending = await db.query(
      `SELECT p.vault,p.factory,p.launch_block,p.initial_shares,p.isolated
       FROM chain_v1.portfolio p
       JOIN chain_v1.stream_head h USING (scope_id,generation_id,stream_id)
       JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
       LEFT JOIN fusion_app.catalog_summary s ON ${matches}
       WHERE p.scope_id=$1 AND p.generation_id=$2 AND p.stream_id='local' AND p.launch_block<=$3
         AND h.through_block=$3 AND h.through_hash=$4
         AND c.through_block=$3 AND c.through_hash=$4 AND c.through_timestamp=$5
         AND s.vault IS NULL
       ORDER BY p.vault LIMIT $6`,
      [...key, batchSize],
    );
    if (!pending.rows.length) return ok(0);
    const launches = z.array(launch).safeParse(pending.rows);
    if (!launches.success) return err({ code: "INVALID_MARK" });
    const samples = await readSamples(
      db,
      store,
      BigInt(block.number),
      launches.data.map((row) => row.vault),
    );
    if (samples.kind === "error") return samples;
    const history = new Map<string, TimedSample[]>();
    for (const sample of samples.value) {
      const series = history.get(sample.mark.address) ?? [];
      series.push(sample);
      history.set(sample.mark.address, series);
    }
    const rows = launches.data.map(({ vault, factory, launch_block, initial_shares, isolated }) => ({
      vault,
      factory,
      launch_block,
      initial_shares: String(initial_shares),
      isolated,
      performance: summarizePerformance(
        history.get(vault) ?? [],
        { block: launch_block, supply: initial_shares, isolated },
        block,
      ),
    }));
    await db.query(
      `INSERT INTO fusion_app.catalog_summary
         (scope_id,generation_id,block_number,block_hash,block_timestamp,vault,factory,launch_block,initial_shares,isolated,performance)
       SELECT $1,$2,$3,$4,$5,vault,factory,launch_block,initial_shares,isolated,performance
       FROM jsonb_to_recordset($6::jsonb) AS r(vault text,factory text,launch_block numeric,initial_shares numeric,isolated boolean,performance jsonb)
       ON CONFLICT(scope_id,vault) DO UPDATE SET
         generation_id=excluded.generation_id, block_number=excluded.block_number, block_hash=excluded.block_hash,
         block_timestamp=excluded.block_timestamp, factory=excluded.factory, launch_block=excluded.launch_block,
         initial_shares=excluded.initial_shares, isolated=excluded.isolated, performance=excluded.performance`,
      [...key, JSON.stringify(rows)],
    );
    return ok(rows.length);
  });
}

const summary = z.object({ vault: address, performance: performanceSummarySchema });

/** The caller verifies the current head and registry in this same transaction.
 * A live price can arrive ahead of the stored mark. Reconstruct that vault
 * from canonical samples so that the new point is visible immediately. */
export async function readCatalogSummary(
  db: PoolClient,
  scope: Scope,
  block: BlockRef,
  live: ReadonlySet<string>,
): Promise<Map<string, PerformanceSummary>> {
  const result = await db.query(
    `SELECT s.vault,s.performance
     FROM chain_v1.portfolio p JOIN fusion_app.catalog_summary s ON ${matches}
     WHERE p.scope_id=$1 AND p.generation_id=$2 AND p.stream_id='local'`,
    parameters(scope, block),
  );
  const summaries = new Map<string, PerformanceSummary>();
  for (const input of result.rows) {
    const parsed = summary.safeParse(input);
    if (!parsed.success) continue;
    const { vault, performance } = parsed.data;
    if (performance.hasCompleteHead || !live.has(vault)) summaries.set(vault, performance);
  }
  return summaries;
}
