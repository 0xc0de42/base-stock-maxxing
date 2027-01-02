import { err, nonnegativeDecimalSchema, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { registrationEvidence } from "../../../packages/catalog-contracts/src/fork-operations.js";
import { clankerPath } from "../../../packages/catalog-contracts/src/route-schema.js";
import { transaction } from "./database.js";
import type { IndexedContext } from "./features.js";
import { address, hash, uint, type Outcome } from "./model.js";
import { currentTrending, type RankedToken } from "./trending.js";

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
const pairType = z.enum(["USDC", "WETH", "ETH", "OTHER"]).nullable().catch(null);
const launch = z.object({
  token: address,
  issuer: address,
  launch: registrationEvidence.shape.launch,
  route: clankerPath,
  token_decimals: z.int().min(0).max(18).nullable(),
  route_digest: hash,
  registration_required: z.literal(false),
  expires_at: z.date(),
  checked_at: z.date(),
  spot_usdc: nonnegativeDecimalSchema.nullable(),
  name: label(256),
  symbol: label(64),
  enriched_name: label(256),
  enriched_symbol: label(64),
  pair_type: pairType,
  block_timestamp: count.nullable(),
});

export type Launch = z.output<typeof launch>;

const index = z.int().nonnegative();
const indexedLaunch = z.object({
  token: address,
  name: label(256),
  symbol: label(64),
  pair_type: pairType,
  block_timestamp: count.nullable(),
  position: z.object({ blockNumber: index, transactionIndex: index, logIndex: index }).nullable(),
});
/** An authenticated launch, whatever the state of its route. Listing it grants nothing. */
export type IndexedLaunch = z.output<typeof indexedLaunch>;

/** Newest launch first. A repeated token keeps the event that route checks use. */
async function readIndexed(
  { store }: IndexedContext,
  db: PoolClient,
  addresses: string[] | null,
): Promise<Outcome<IndexedLaunch[]>> {
  const result = await db.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (m.token) m.token,m.name,m.symbol,m.pair_type,m.block_timestamp,
         CASE WHEN l.event_id IS NOT NULL THEN jsonb_build_object('blockNumber',l.block_number,
           'transactionIndex',l.transaction_index,'logIndex',l.log_index) END AS position
       FROM chain_v1.launch_metadata m
       LEFT JOIN fusion_app.covered_launch l ON l.scope_id=m.scope_id AND l.generation_id=m.generation_id
         AND l.stream_id=m.stream_id AND l.event_id=m.event_id AND l.token=m.token
       WHERE m.scope_id=$1 AND m.generation_id=$2 AND m.stream_id='base'
         AND ($3::text[] IS NULL OR m.token=ANY($3))
       ORDER BY m.token, l.event_id IS NULL, m.block_timestamp, m.event_id
     ) listed
     ORDER BY (position->>'blockNumber')::bigint DESC NULLS LAST, (position->>'transactionIndex')::int DESC,
       (position->>'logIndex')::int DESC, block_timestamp DESC NULLS LAST, token ASC`,
    [store.scopeId, store.generationId, addresses],
  );
  const parsed = z.array(indexedLaunch).safeParse(result.rows);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_PAGE" });
}

interface LaunchInventory {
  progress: Pick<RouteProgress, "fromBlock" | "throughBlock">;
  /** The whole launch window and a usable ranking were read. Says nothing about route checks. */
  listingComplete: boolean;
  /** Every indexed launch has a conclusive route outcome. */
  checksComplete: boolean;
  /** Launches with current evidence for both trade directions and a matching registration. */
  launches: Launch[];
  /** Every other indexed launch. */
  unready: IndexedLaunch[];
  trending: readonly RankedToken[];
  epochs: string[];
}

/** Discovery and eligibility are separate reads of one database snapshot. Only
 * `ready_clanker` admits a launch. Labels are optional and never admit one. */
export function readLaunches(
  ctx: IndexedContext,
  selection: "all" | "eligibility" | string[] = "all",
): Promise<Outcome<LaunchInventory>> {
  const addresses = Array.isArray(selection) ? selection : null;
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
      `SELECT t.token,t.issuer,t.launch,t.route,t.token_decimals,t.route_digest,t.registration_required,t.expires_at,t.checked_at,t.spot_usdc::text,
        m.name,m.symbol,m.pair_type,m.block_timestamp,t.name AS enriched_name,t.symbol AS enriched_symbol
       FROM fusion_app.ready_clanker t
       LEFT JOIN chain_v1.launch_metadata m ON m.scope_id=t.scope_id AND m.generation_id=t.generation_id
         AND m.stream_id=t.launch_stream_id AND m.event_id=t.event_id AND m.token=t.token
       WHERE t.scope_id=$1 AND t.generation_id=$2 AND t.stream_id='local' AND t.launch_stream_id='base'
         AND t.block_number=$3 AND t.block_hash=$4 AND t.factory=$5 AND t.executor=$6 AND t.policy_version=$7
         AND t.expires_at>clock_timestamp() AND ($8::text[] IS NULL OR t.token=ANY($8))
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
        addresses,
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
    if (!addresses && complete && !known && candidates >= indexed) {
      const state = await routeProgress(ctx, db);
      if (state.kind === "error") return state;
      known = state.value.complete && state.value.tradable === parsed.data.length;
    }
    // An immutable page already owns its labels and order. Only ready
    // routes, coverage and the cursor epochs contribute to eligibility.
    const listed = selection === "eligibility" ? ok([]) : await readIndexed(ctx, db, addresses);
    if (listed.kind === "error") return listed;
    const trending = await currentTrending(store, db);
    const ready = new Set(parsed.data.map((item) => item.token));
    return ok({
      progress: { fromBlock: from_block, throughBlock: through_block },
      listingComplete: complete && trending.kind === "ok",
      checksComplete: known,
      launches: parsed.data,
      unready: listed.value.filter((item) => !ready.has(item.token)),
      trending: trending.kind === "ok" ? trending.value : [],
      epochs: epochs.data.map((row) => String(row.epoch)),
    });
  });
}
