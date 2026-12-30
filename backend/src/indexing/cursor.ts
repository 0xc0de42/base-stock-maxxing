import { isDeepStrictEqual } from "node:util";
import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { consumerKey, transaction, type Store } from "./database.js";
import {
  address,
  hash,
  sameScope,
  uint,
  type Anchor,
  type Cursor,
  type Head,
  type Outcome,
  type Page,
  type PhaseListener,
  type Scope,
} from "./model.js";

const anchor = z.object({ block: uint, hash });
const cursorRow = z.object({
  through_block: uint.nullable(),
  through_hash: hash.nullable(),
  partial_block: uint.nullable(),
  partial_hash: hash.nullable(),
  transaction_index: z.int().nonnegative().nullable(),
  log_index: z.int().nonnegative().nullable(),
  consumed_count: z.int().positive().nullable(),
  target_block: uint.nullable(),
  target_hash: hash.nullable(),
  epoch: uint,
  version: uint,
});

async function lockedCursor(db: PoolClient, key: Scope): Promise<Outcome<Cursor>> {
  const { rows } = await db.query(`SELECT * FROM fusion_app.consumer_cursor WHERE ${consumerKey} FOR UPDATE`, [
    key.scopeId,
    key.generationId,
  ]);
  if (rows.length === 0) return ok({ through: none(), partial: none(), version: 0n, epoch: 0n });
  const row = cursorRow.safeParse(rows[0]);
  if (!row.success) return err({ code: "INVALID_CURSOR" });
  const c = row.data;
  if (
    c.target_block !== c.partial_block ||
    c.target_hash !== c.partial_hash ||
    (c.partial_block !== null && c.through_block !== null && c.partial_block !== c.through_block + 1n)
  )
    return err({ code: "INVALID_CURSOR" });
  return ok({
    through:
      c.through_block !== null && c.through_hash !== null
        ? some({ block: c.through_block, hash: c.through_hash })
        : none(),
    partial:
      c.partial_block !== null &&
      c.partial_hash !== null &&
      c.transaction_index !== null &&
      c.log_index !== null &&
      c.consumed_count !== null
        ? some({
            block: c.partial_block,
            hash: c.partial_hash,
            transactionIndex: c.transaction_index,
            logIndex: c.log_index,
            consumed: c.consumed_count,
          })
        : none(),
    version: c.version,
    epoch: c.epoch,
  });
}

async function saveCursor(db: PoolClient, key: Scope, cursor: Cursor): Promise<void> {
  const through = cursor.through.kind === "some" ? cursor.through.value : null;
  const partial = cursor.partial.kind === "some" ? cursor.partial.value : null;
  await db.query(
    `UPDATE fusion_app.consumer_cursor SET
       through_block=$3, through_hash=$4, partial_block=$5, partial_hash=$6,
       transaction_index=$7, log_index=$8, consumed_count=$9, target_block=$5, target_hash=$6,
       epoch=$10, version=$11, reconciled_at=clock_timestamp()
     WHERE ${consumerKey}`,
    [
      key.scopeId,
      key.generationId,
      through?.block,
      through?.hash,
      partial?.block,
      partial?.hash,
      partial?.transactionIndex,
      partial?.logIndex,
      partial?.consumed,
      cursor.epoch,
      cursor.version,
    ],
  );
}

async function rewind(db: PoolClient, head: Head, cursor: Cursor): Promise<Outcome<Cursor>> {
  const key = [head.scopeId, head.generationId];
  const common = await db.query(
    `SELECT a.through_block AS block, a.through_hash AS hash FROM fusion_app.consumer_anchor a
     JOIN chain_v1.checkpoint c USING (scope_id, generation_id, stream_id, through_block, through_hash)
     WHERE ${consumerKey} AND a.through_block BETWEEN $3 AND $4
     ORDER BY a.through_block DESC LIMIT 1`,
    [...key, head.fromBlock, head.throughBlock],
  );
  let through: Option<Anchor> = none();
  if (common.rows.length) {
    const parsed = anchor.safeParse(common.rows[0]);
    if (!parsed.success) return err({ code: "INVALID_CURSOR" });
    through = some(parsed.data);
  }
  const cutoff = through.kind === "some" ? through.value.block : -1n;
  const next = { through, partial: none<never>(), version: cursor.version + 1n, epoch: cursor.epoch + 1n };
  await db.query(`DELETE FROM fusion_app.consumer_anchor WHERE ${consumerKey} AND through_block > $3`, [
    ...key,
    cutoff,
  ]);
  // Cancel every effect above the common prefix. Replaying a previously
  // cancelled canonical event will explicitly restore or reschedule it.
  await db.query(
    `UPDATE fusion_app.job SET state='cancelled', lease_token=NULL, lease_expires_at=NULL, next_retry_at=NULL
     WHERE ${consumerKey} AND block_number > $3 AND state <> 'cancelled'`,
    [...key, cutoff],
  );
  await db.query(
    `UPDATE fusion_app.job SET state='pending', epoch=$4, lease_token=NULL, lease_expires_at=NULL, next_retry_at=NULL
     WHERE ${consumerKey} AND block_number <= $3 AND state IN ('pending','running')`,
    [...key, cutoff, next.epoch],
  );
  await saveCursor(db, head, next);
  return ok(next);
}

type Inspection = { kind: "current" | "rewind"; cursor: Cursor };

async function inspectCursor(db: PoolClient, store: Store, head: Head): Promise<Outcome<Inspection>> {
  const current = await lockedCursor(db, store);
  if (current.kind === "error") return current;
  const key = [store.scopeId, store.generationId];
  const active = await db.query(
    `SELECT h.through_block AS block, h.through_hash AS hash FROM chain_v1.stream_head h
       JOIN chain_v1.checkpoint c USING (scope_id, generation_id, stream_id)
       WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
         AND h.from_block=$3 AND c.through_block=$4 AND c.through_hash=$5
         AND (h.through_block > $4 OR (h.through_block=$4 AND h.through_hash=$5))`,
    [...key, head.fromBlock, head.throughBlock, head.throughHash],
  );
  const boundary = anchor.safeParse(active.rows[0]);
  if (!boundary.success) return err({ code: "HEAD_UNAVAILABLE" });
  const cursor = current.value;
  for (const position of [cursor.through, cursor.partial]) {
    if (position.kind === "none") continue;
    const saved = position.value;
    if (saved.block < head.fromBlock) return err({ code: "COVERAGE_GAP" });
    if (saved.block <= head.throughBlock) {
      const result = await db.query(
        `SELECT through_hash FROM chain_v1.checkpoint WHERE scope_id=$1 AND generation_id=$2
           AND stream_id='local' AND through_block=$3`,
        [...key, saved.block],
      );
      const row = z.object({ through_hash: hash }).safeParse(result.rows[0]);
      if (!row.success) return err({ code: "COVERAGE_GAP" });
      if (row.data.through_hash === saved.hash) continue;
    }
    if (boundary.data.block !== head.throughBlock) return err({ code: "STALE_BATCH" });
    return ok({ kind: "rewind", cursor });
  }
  if (cursor.through.kind === "some" && cursor.through.value.block === head.throughBlock) {
    await db.query(`UPDATE fusion_app.consumer_cursor SET reconciled_at=clock_timestamp() WHERE ${consumerKey}`, key);
  }
  return ok({ kind: "current", cursor });
}

// /sql/db may serve a temporary prefix during backfill. Release the lock
// before checking readiness and re-reading the HTTP head, then repeat every
// SQL proof under lock before invalidating a single job.
export async function reconcileCursor(
  store: Store,
  head: Head,
  readyHead: () => Promise<Outcome<Head>>,
): Promise<Outcome<Cursor>> {
  if (!sameScope(store, head)) return err({ code: "INVALID_HEAD" });
  const initial = await transaction(store, (db) => inspectCursor(db, store, head));
  if (initial.kind === "error") return initial;
  if (initial.value.kind === "current") return ok(initial.value.cursor);
  const confirmed = await readyHead();
  if (confirmed.kind === "error") return confirmed;
  if (!isDeepStrictEqual(confirmed.value, head)) return err({ code: "STALE_BATCH" });
  return transaction(store, async (db) => {
    const latest = await inspectCursor(db, store, head);
    if (latest.kind === "error") return latest;
    if (latest.value.kind !== "rewind" || !isDeepStrictEqual(initial.value.cursor, latest.value.cursor)) {
      return err({ code: "STALE_BATCH" });
    }
    return rewind(db, head, latest.value.cursor);
  });
}

const eventProof = z.object({
  event_id: hash,
  emitter: address,
  block_hash: hash,
  kind: z.string(),
  transaction_index: z.int(),
  log_index: z.int(),
  seed_id: hash.nullable(),
  vault: address.nullable(),
});

// Compare the actual next keyset prefix with the fetched page. A matching
// count alone cannot detect skipped events or a truncated transaction.
async function verifyPage(db: PoolClient, cursor: Cursor, page: Page): Promise<Outcome<void>> {
  const { target: c, logs, partial } = page;
  const key = [c.scopeId, c.generationId, c.throughBlock];
  const verified = await db.query(
    `SELECT 1 FROM chain_v1.checkpoint c JOIN chain_v1.stream_head h USING (scope_id,generation_id,stream_id)
     WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
       AND c.from_block=$3 AND c.through_block=$3 AND c.through_hash=$4 AND c.through_timestamp=$5
       AND c.previous_hash IS NOT DISTINCT FROM $6 AND c.log_count=$7 AND c.source_counts=$8::jsonb
       AND (h.through_block > $3 OR (h.through_block=$3 AND h.through_hash=$4))
       AND ((h.from_block=$3 AND $6 IS NULL) OR (h.from_block<$3 AND EXISTS (
         SELECT 1 FROM chain_v1.checkpoint p WHERE p.scope_id=$1 AND p.generation_id=$2 AND p.stream_id='local'
           AND p.through_block=$3::numeric-1 AND p.through_hash=$6
       )))`,
    [...key, c.throughHash, c.throughTimestamp, c.previousHash, c.logCount, JSON.stringify(c.sourceCounts)],
  );
  if (verified.rowCount !== 1) return err({ code: "STALE_BATCH" });
  const after = cursor.partial.kind === "some" ? cursor.partial.value : null;
  const proof = await db.query(
    `SELECT l.event_id,l.emitter,l.block_hash,l.kind,l.transaction_index,l.log_index,s.event_id AS seed_id,s.vault
     FROM chain_v1.event_log l
     LEFT JOIN chain_v1.portfolio p ON p.scope_id=l.scope_id AND p.generation_id=l.generation_id AND p.stream_id=l.stream_id
       AND p.creation_event_id=l.event_id AND p.factory=l.emitter AND p.source_id=l.source_id AND p.vault=p.token
     LEFT JOIN chain_v1.settlement s ON s.scope_id=p.scope_id AND s.generation_id=p.generation_id AND s.stream_id=p.stream_id
       AND s.event_id=p.seed_event_id AND s.vault=p.vault AND s.kind='Deposited'
       AND s.shares=p.initial_shares AND s.quote=p.initial_spend AND s.actor=p.creator
     WHERE l.scope_id=$1 AND l.generation_id=$2 AND l.stream_id='local' AND l.block_number=$3
       AND (l.transaction_index, l.log_index) > ($4, $5)
     ORDER BY l.transaction_index,l.log_index LIMIT $6`,
    [...key, after?.transactionIndex ?? -1, after?.logIndex ?? -1, logs.length + 1],
  );
  const rows = z.array(eventProof).safeParse(proof.rows);
  const expected = logs.length + (partial.kind === "some" ? 1 : 0);
  if (!rows.success || rows.data.length !== expected) return err({ code: "COVERAGE_GAP" });
  const seeds = new Map<string, { transaction: number; emitter: string }>();
  for (const [i, log] of logs.entries()) {
    const row = rows.data[i];
    if (
      row.event_id !== log.eventId ||
      row.emitter !== log.emitter ||
      row.block_hash !== c.throughHash ||
      row.kind !== log.kind ||
      row.transaction_index !== log.transactionIndex ||
      row.log_index !== log.logIndex
    ) {
      return err({ code: "COVERAGE_GAP" });
    }
    if (log.kind === "Deposited") {
      seeds.set(log.eventId, { transaction: log.transactionIndex, emitter: log.emitter });
      continue;
    }
    if (row.seed_id === null) return err({ code: "INVALID_PAGE" });
    const seed = seeds.get(row.seed_id);
    if (!seed || seed.transaction !== log.transactionIndex || seed.emitter !== row.vault)
      return err({ code: "INVALID_PAGE" });
    seeds.delete(row.seed_id);
  }
  if (
    seeds.size ||
    (partial.kind === "some" && rows.data[logs.length].transaction_index === partial.value.transactionIndex)
  ) {
    return err({ code: "INVALID_PAGE" });
  }
  return ok(undefined);
}

export async function commitPage(
  store: Store,
  prior: Cursor,
  page: Page,
  onPhase?: PhaseListener,
): Promise<Outcome<Cursor>> {
  if (!sameScope(store, page.target)) return err({ code: "INVALID_CHECKPOINT" });
  const key = [store.scopeId, store.generationId];
  const ids = page.logs.filter((log) => log.kind === "PortfolioCreated").map((log) => log.eventId);
  const result = await transaction(store, async (db) => {
    await db.query(
      `INSERT INTO fusion_app.consumer_cursor(scope_id,generation_id,stream_id,consumer)
       VALUES ($1,$2,'local','fusion') ON CONFLICT DO NOTHING`,
      key,
    );
    const current = await lockedCursor(db, store);
    if (current.kind === "error") return current;
    if (!isDeepStrictEqual(current.value, prior)) return err({ code: "STALE_BATCH" });
    const verified = await verifyPage(db, prior, page);
    if (verified.kind === "error") return verified;
    const through = { block: page.target.throughBlock, hash: page.target.throughHash };
    if (ids.length) {
      await db.query(
        `INSERT INTO fusion_app.job AS j
           (scope_id,generation_id,stream_id,consumer,kind,event_id,handler_version,block_number,block_hash,epoch)
         SELECT $1,$2,'local','fusion','metadata',event_id,1,$3,$4,$5 FROM unnest($6::text[]) AS ids(event_id)
         ON CONFLICT (scope_id,generation_id,stream_id,consumer,kind,event_id,handler_version) DO UPDATE SET
           state=CASE WHEN EXISTS (
             SELECT 1 FROM fusion_app.token_enrichment e
             WHERE e.scope_id=j.scope_id AND e.generation_id=j.generation_id AND e.stream_id=j.stream_id
               AND e.source_event_id=j.event_id AND e.enrichment_version=j.handler_version
           ) THEN 'completed' ELSE 'pending' END,
           epoch=EXCLUDED.epoch, failure_code=NULL
         WHERE j.state='cancelled' AND j.block_number=EXCLUDED.block_number AND j.block_hash=EXCLUDED.block_hash`,
        [...key, through.block, through.hash, prior.epoch, ids],
      );
    }
    if (page.partial.kind === "none") {
      await db.query(
        `INSERT INTO fusion_app.consumer_anchor(scope_id,generation_id,stream_id,consumer,through_block,through_hash)
         VALUES ($1,$2,'local','fusion',$3,$4)`,
        [...key, through.block, through.hash],
      );
    }
    const next: Cursor = {
      through: page.partial.kind === "some" ? prior.through : some(through),
      partial: page.partial,
      version: prior.version + 1n,
      epoch: prior.epoch,
    };
    await saveCursor(db, store, next);
    onPhase?.("beforeCommit", ids);
    return ok(next);
  });
  if (result.kind === "ok") onPhase?.("afterCommit", ids);
  return result;
}
