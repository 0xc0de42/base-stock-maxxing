import { randomUUID } from "node:crypto";
import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { z } from "zod";
import { consumerKey, transaction, type Store } from "./database.js";
import { address, hash, uint, type Outcome, type PhaseListener } from "./model.js";

const attempts = 5;
const leaseRow = z.object({ event_id: hash, lease_token: z.string(), epoch: uint });
export interface Lease {
  readonly eventId: string;
  readonly token: string;
  readonly epoch: bigint;
}

async function claim(store: Store, leaseMs: number): Promise<Outcome<Option<Lease>>> {
  return transaction(store, async (db) => {
    const key = [store.scopeId, store.generationId];
    await db.query(
      `UPDATE fusion_app.job SET state='failed',failure_code='ATTEMPTS_EXHAUSTED',
       lease_token=NULL,lease_expires_at=NULL,next_retry_at=NULL
       WHERE ${consumerKey} AND kind='metadata' AND handler_version=1 AND attempts >= $3
       AND (state='pending' OR (state='running' AND lease_expires_at <= clock_timestamp()))`,
      [...key, attempts],
    );
    const result = await db.query(
      `WITH candidate AS (
         SELECT j.event_id FROM fusion_app.job j
         JOIN fusion_app.consumer_cursor c USING (scope_id,generation_id,stream_id,consumer,epoch)
         WHERE ${consumerKey} AND j.kind='metadata' AND j.handler_version=1
           AND ((j.state='pending' AND (j.next_retry_at IS NULL OR j.next_retry_at <= clock_timestamp()))
             OR (j.state='running' AND j.lease_expires_at <= clock_timestamp()))
         ORDER BY j.block_number,j.event_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
       )
       UPDATE fusion_app.job j SET state='running', attempts=j.attempts+1, next_retry_at=NULL,
         lease_token=$3, lease_expires_at=clock_timestamp()+($4 * interval '1 millisecond')
       FROM candidate WHERE ${consumerKey} AND j.event_id=candidate.event_id AND j.kind='metadata' AND j.handler_version=1
       RETURNING j.event_id,j.lease_token,j.epoch`,
      [...key, randomUUID(), leaseMs],
    );
    if (!result.rows.length) return ok(none<Lease>());
    const row = leaseRow.safeParse(result.rows[0]);
    if (!row.success) return err({ code: "INVALID_JOB" });
    return ok(some({ eventId: row.data.event_id, token: row.data.lease_token, epoch: row.data.epoch }));
  });
}

const leaseGuard = `${consumerKey} AND kind='metadata' AND handler_version=1 AND event_id=$3
  AND lease_token=$4 AND epoch=$5 AND state='running' AND lease_expires_at > clock_timestamp()`;
type Completion = "completed" | "pending" | "failed";
const metadata = z.object({
  token: address,
  name: z.string().trim().min(1),
  symbol: z.string().trim().min(1),
});

// No URI fetch. Revalidate membership and lease in the same snapshot as
// publication. A later reorg is independently fenced by the canonical view.
export function finishMetadata(store: Store, lease: Lease): Promise<Outcome<Completion>> {
  return transaction<Completion>(store, async (db) => {
    // Start with the one leased event. PostgreSQL can otherwise join the entire
    // checkpoint and portfolio views before applying the lease filter. Keep
    // this local to the transaction so other users of the pool are unaffected.
    await db.query("SET LOCAL join_collapse_limit = 1");
    const key = [store.scopeId, store.generationId, lease.eventId, lease.token, lease.epoch];
    const source = await db.query(
      `WITH leased AS (
         SELECT * FROM fusion_app.job WHERE ${leaseGuard} FOR UPDATE
       )
       SELECT p.token,p.name,p.symbol FROM leased j
       JOIN fusion_app.consumer_cursor c USING (scope_id,generation_id,stream_id,consumer,epoch)
       JOIN chain_v1.event_log l USING (scope_id,generation_id,stream_id,event_id,block_number,block_hash)
       JOIN chain_v1.checkpoint b USING (scope_id,generation_id,stream_id)
       JOIN chain_v1.stream_head h USING (scope_id,generation_id,stream_id)
       JOIN chain_v1.portfolio p USING (scope_id,generation_id,stream_id)
       WHERE l.kind='PortfolioCreated' AND l.emitter=p.factory AND l.source_id=p.source_id
         AND p.creation_event_id=j.event_id AND p.vault=p.token
         AND b.through_block=j.block_number AND b.through_hash=j.block_hash
         AND b.through_block BETWEEN h.from_block AND h.through_block
         AND (b.through_block<h.through_block OR b.through_hash=h.through_hash)`,
      key,
    );
    if (source.rowCount !== 1) return err({ code: "STALE_LEASE" });
    const parsed = metadata.safeParse(source.rows[0]);
    if (!parsed.success) {
      const updated = await db.query(
        `UPDATE fusion_app.job SET lease_token=NULL,lease_expires_at=NULL,failure_code='MISSING_METADATA',
         state=CASE WHEN attempts >= $6 THEN 'failed' ELSE 'pending' END,
         next_retry_at=CASE WHEN attempts < $6 THEN clock_timestamp()+power(2,attempts-1)*interval '1 second' END
         WHERE ${leaseGuard} RETURNING state`,
        [...key, attempts],
      );
      const row = z.object({ state: z.enum(["failed", "pending"]) }).safeParse(updated.rows[0]);
      return row.success ? ok(row.data.state) : err({ code: "STALE_LEASE" });
    }
    const { token, name, symbol } = parsed.data;
    await db.query(
      `INSERT INTO fusion_app.token_enrichment
       (scope_id,generation_id,stream_id,token,source_event_id,enrichment_version,name,symbol,provenance)
       VALUES ($1,$2,'local',$3,$4,1,$5,$6,'indexed') ON CONFLICT DO NOTHING`,
      [store.scopeId, store.generationId, token, lease.eventId, name, symbol],
    );
    const done = await db.query(
      `UPDATE fusion_app.job SET state='completed',lease_token=NULL,lease_expires_at=NULL,failure_code=NULL
       WHERE ${leaseGuard}`,
      key,
    );
    return done.rowCount === 1 ? ok("completed") : err({ code: "STALE_LEASE" });
  });
}

// Set a one-shot wake for an actual retry or lease deadline, including
// another instance's unfinished work. There is no timer scanning logs.
function retryDelay(store: Store): Promise<Outcome<Option<number>>> {
  return transaction(store, async (db) => {
    const result = await db.query(
      `SELECT EXTRACT(epoch FROM (MIN(coalesce(next_retry_at,lease_expires_at,clock_timestamp()))
         - clock_timestamp()))::float8 * 1000 AS delay
       FROM fusion_app.job WHERE ${consumerKey} AND state IN ('pending','running') AND kind='metadata' AND handler_version=1`,
      [store.scopeId, store.generationId],
    );
    const row = z.object({ delay: z.number().nullable() }).safeParse(result.rows[0]);
    if (!row.success) return err({ code: "INVALID_JOB" });
    return ok(row.data.delay === null ? none() : some(Math.max(25, Math.ceil(row.data.delay))));
  });
}

export async function recoverJobs(
  store: Store,
  leaseMs: number,
  onPhase?: PhaseListener,
): Promise<Outcome<Option<number>>> {
  while (!store.signal.aborted) {
    const result = await claim(store, leaseMs);
    if (result.kind === "error") return result;
    if (result.value.kind === "none") return retryDelay(store);
    const lease = result.value.value;
    onPhase?.("leased", [lease.eventId]);
    const finished = await finishMetadata(store, lease);
    if (finished.kind === "error" && finished.error.code !== "STALE_LEASE") return finished;
    if (finished.kind === "ok" && finished.value === "completed") onPhase?.("published", [lease.eventId]);
  }
  return err({ code: "STOPPED" });
}
