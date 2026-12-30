import { err, nonnegativeDecimalSchema, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { registrationEvidence } from "../../../packages/catalog-contracts/src/fork-operations.js";
import { transaction } from "./database.js";
import type { IndexedContext } from "./features.js";
import { address, hash, uint, type Outcome } from "./model.js";

// The canonical views contain windowed deduplication. Repeated inner scans
// of that window made a 100k-launch query exceed the statement deadline.
// Keep this planner choice local to the catalog transaction.
async function planCatalog(db: PoolClient) {
  await db.query("SET LOCAL jit = off; SET LOCAL enable_nestloop = off");
}

const count = uint.transform(Number).pipe(z.int().nonnegative());
const progress = z.object({
  from_block: count,
  through_block: count,
  complete: z.boolean(),
  indexed: count,
  resolved: count,
  rejected: count,
  failed: count,
  tradable: count,
});

export interface RouteProgress {
  readonly fromBlock: number;
  readonly throughBlock: number;
  readonly complete: boolean;
  readonly indexed: number;
  readonly resolved: number;
  readonly pending: number;
  readonly tradable: number;
}

// Count only conclusive outcomes. An absent job, conflicting launch, expired
// quote or unavailable verifier leaves coverage partial, even at the Base pin.
export async function routeProgress(ctx: IndexedContext, db: PoolClient): Promise<Outcome<RouteProgress>> {
  const { store, fork } = ctx;
  await planCatalog(db);
  const result = await db.query(
    `SELECT c.from_block,c.through_block,c.complete AND c.through_block=c.pin_number AS complete,
      (SELECT count(*) FROM chain_v1.launch_metadata
        WHERE scope_id=$1 AND generation_id=$2 AND stream_id='base') AS indexed,
      (SELECT count(*) FROM fusion_app.route_job WHERE scope_id=$1 AND generation_id=$2
        AND block_hash=$5 AND block_number=$6 AND valid_anchor AND state='rejected') AS rejected,
      checked.*
    FROM chain_v1.route_coverage c CROSS JOIN (
      SELECT count(*) AS resolved, count(*) FILTER (WHERE status='failed' AND checked_at<=now()) AS failed,
        count(*) FILTER (WHERE passing AND registration_id IS NOT NULL) AS tradable FROM fusion_app.checked_route
      WHERE scope_id=$1 AND generation_id=$2 AND block_hash=$5 AND block_number=$6
    ) checked
    WHERE c.scope_id=$1 AND c.generation_id=$2 AND c.stream_id='base' AND c.pin_number=$3 AND c.pin_hash=$4`,
    [store.scopeId, store.generationId, fork.pinNumber, fork.pinHash, ctx.blockHash, ctx.blockNumber],
  );
  const parsed = z.array(progress).length(1).safeParse(result.rows);
  if (!parsed.success) return err({ code: "COVERAGE_GAP" });
  const { indexed, resolved, rejected, failed, tradable, complete, from_block, through_block } = parsed.data[0];
  const pending = indexed - rejected - failed - tradable;
  if (pending < 0 || resolved + rejected > indexed || failed + tradable > resolved)
    return err({ code: "INVALID_PAGE" });
  return ok({
    indexed,
    resolved,
    pending,
    tradable,
    complete: complete && pending === 0,
    fromBlock: from_block,
    throughBlock: through_block,
  });
}

const label = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\p{Cc}]+$/u)
    .nullable()
    .catch(null);
const launch = z.object({
  token: address,
  issuer: address,
  launch: registrationEvidence.shape.launch,
  route_digest: hash,
  registration_required: z.literal(false),
  expires_at: z.date(),
  checked_at: z.date(),
  spot_usdc: nonnegativeDecimalSchema.nullable(),
  name: label(256),
  symbol: label(64),
  enriched_name: label(256),
  enriched_symbol: label(64),
  pair_type: z.enum(["USDC", "WETH", "ETH", "OTHER"]).nullable().catch(null),
  block_timestamp: count.nullable(),
});

export type Launch = z.output<typeof launch>;

interface LaunchInventory {
  progress: Pick<RouteProgress, "fromBlock" | "throughBlock" | "complete">;
  launches: Launch[];
  epochs: string[];
}

/** Only the eligible subset crosses the database boundary. Labels are
 * optional, and a metadata join can never create a candidate. */
export function readLaunches(ctx: IndexedContext): Promise<Outcome<LaunchInventory>> {
  return transaction(ctx.store, async (db) => {
    const { store, fork } = ctx;
    await planCatalog(db);
    // A structural backlog already proves enumeration is incomplete. Only
    // count conclusive negative checks when they could establish a total.
    const window = await db.query(
      `SELECT c.from_block,c.through_block,c.complete AND c.through_block=c.pin_number AS complete,
        (SELECT count(*) FROM chain_v1.launch_metadata WHERE scope_id=$1 AND generation_id=$2 AND stream_id='base') AS indexed,
        (SELECT count(*) FROM fusion_app.resolve_route WHERE scope_id=$1 AND generation_id=$2
          AND executor=$5 AND factory=$6 AND policy_version=$7 AND state IN ('completed','rejected')) AS candidates
       FROM chain_v1.route_coverage c
       WHERE c.scope_id=$1 AND c.generation_id=$2 AND c.stream_id='base' AND c.pin_number=$3 AND c.pin_hash=$4`,
      [store.scopeId, store.generationId, fork.pinNumber, fork.pinHash, fork.executor, fork.factory, fork.policy ?? 1],
    );
    const boundary = z
      .array(
        progress
          .pick({ from_block: true, through_block: true, complete: true, indexed: true })
          .extend({ candidates: count }),
      )
      .length(1)
      .safeParse(window.rows);
    if (!boundary.success) return err({ code: "COVERAGE_GAP" });
    const { complete, from_block, through_block, indexed, candidates } = boundary.data[0];
    const cursors = await db.query(
      `SELECT epoch FROM fusion_app.consumer_cursor WHERE scope_id=$1 AND generation_id=$2
        AND stream_id IN ('base','local') AND consumer='fusion' ORDER BY stream_id`,
      [store.scopeId, store.generationId],
    );
    const epochs = z
      .array(z.object({ epoch: uint }))
      .max(2)
      .safeParse(cursors.rows);
    if (!epochs.success) return err({ code: "INVALID_CHECKPOINT" });
    const rows = await db.query(
      `SELECT t.token,t.issuer,t.launch,t.route_digest,t.registration_required,t.expires_at,t.checked_at,t.spot_usdc::text,
        m.name,m.symbol,m.pair_type,m.block_timestamp,t.name AS enriched_name,t.symbol AS enriched_symbol
       FROM fusion_app.ready_clanker t
       LEFT JOIN chain_v1.launch_metadata m ON m.scope_id=t.scope_id AND m.generation_id=t.generation_id
         AND m.stream_id=t.launch_stream_id AND m.event_id=t.event_id AND m.token=t.token
       WHERE t.scope_id=$1 AND t.generation_id=$2 AND t.stream_id='local' AND t.launch_stream_id='base'
         AND t.block_number=$3 AND t.block_hash=$4 AND t.factory=$5 AND t.executor=$6 AND t.policy_version=$7
         AND t.expires_at>clock_timestamp()
       ORDER BY (t.launch->>'blockNumber')::bigint DESC, (t.launch->>'transactionIndex')::int DESC,
         (t.launch->>'logIndex')::int DESC, t.token ASC`,
      [
        store.scopeId,
        store.generationId,
        ctx.blockNumber,
        ctx.blockHash,
        fork.factory,
        fork.executor,
        fork.policy ?? 1,
      ],
    );
    const parsed = z.array(launch).safeParse(rows.rows);
    if (
      !parsed.success ||
      parsed.data.length > indexed ||
      new Set(parsed.data.map((item) => item.token)).size !== parsed.data.length
    )
      return err({ code: "INVALID_PAGE" });
    let known = complete && parsed.data.length === indexed;
    if (complete && !known && candidates >= indexed) {
      const state = await routeProgress(ctx, db);
      if (state.kind === "error") return state;
      known = state.value.complete && state.value.tradable === parsed.data.length;
    }
    return ok({
      progress: { fromBlock: from_block, throughBlock: through_block, complete: known },
      launches: parsed.data,
      epochs: epochs.data.map((row) => String(row.epoch)),
    });
  });
}
