import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Client } from "pg";
import { z } from "zod";
import {
  reviewDigest,
  reviewPayload,
  type ReviewPayload,
} from "../../../packages/catalog-contracts/src/nested-review.js";
import { transaction, type Store } from "./database.js";
import type { IndexedContext } from "./features.js";
import type { ConsumerError, Outcome } from "./model.js";

export function purgeReviews(store: Store): Promise<Outcome<void>> {
  return transaction(store, async (db) => {
    await db.query("DELETE FROM fusion_app.review_request WHERE deadline<=now()");
    return ok(undefined);
  });
}

const identity = `scope_id=$1 AND generation_id=$2 AND runtime_generation=$3 AND manifest_hash=$4
  AND deployment_hash=$5 AND block_number=$6 AND block_hash=$7 AND factory=$8`;
function binding(ctx: IndexedContext) {
  return [
    ctx.store.scopeId,
    ctx.store.generationId,
    ctx.runtime.generation,
    ctx.manifestHash,
    ctx.fork.deploymentHash,
    ctx.blockNumber,
    ctx.blockHash,
    ctx.fork.factory,
  ];
}

export function currentReviewBlock(ctx: IndexedContext): Promise<Outcome<boolean>> {
  return transaction(ctx.store, async (db) => {
    const result = await db.query(`SELECT 1 FROM fusion_app.review_checkpoint WHERE ${identity}`, binding(ctx));
    return ok(result.rowCount === 1);
  });
}

function wait(db: Client, signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    function wake() {
      signal.removeEventListener("abort", wake);
      db.off("notification", wake);
      clearTimeout(timer);
      resolve();
    }
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
    db.once("notification", wake);
  });
}

const answer = z.object({ result: z.json(), expires_at: z.date().nullable() });
type Evidence = { result: unknown; expiresAt: number };
type ReviewResult = Result<Evidence, ConsumerError | { code: "REVIEW_BUSY" }>;
const inFlight = new WeakMap<Store["pool"], number>();

// Each waiter owns its subscription. Wakeups carry no payload, and every
// completion must still be active in the canonical view. A missing wakeup
// costs at most one bounded wait, including the final read before timeout.
export async function requestReview(ctx: IndexedContext, input: ReviewPayload): Promise<ReviewResult> {
  const { store } = ctx;
  if (store.signal.aborted) return err({ code: "STOPPED" });
  const parsed = reviewPayload.safeParse(input);
  if (!parsed.success) return err({ code: "INVALID_OPTIONS" });
  const payload = parsed.data;
  const digest = await reviewDigest(payload);
  const sender = payload.kind === "basket" ? payload.action.sender.toLowerCase() : null;
  const id = randomUUID();
  const key = [store.scopeId, store.generationId, id];
  const timeout = payload.kind === "basket" ? 35_000 : 30_000;
  const deadline = Date.now() + timeout;
  // Waiters have a separate, bounded connection budget. A pair of slow
  // traces must never prevent the API from checking health or cancellation.
  const { pool } = store;
  const count = inFlight.get(pool) ?? 0;
  if (count >= 2) return err({ code: "REVIEW_BUSY" });
  const { connectionString } = pool.options;
  if (!connectionString) return err({ code: "DATABASE_IO", reason: "REVIEW_CONNECTION" });
  inFlight.set(pool, count + 1);
  try {
    const db = new Client({
      connectionString,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
      lock_timeout: 2000,
    });
    const connection = new AbortController();
    const disconnected = () => connection.abort();
    const signal = AbortSignal.any([store.signal, connection.signal]);
    db.on("error", disconnected);
    try {
      await db.connect();
      await db.query("LISTEN review_result");
      if (signal.aborted) return err({ code: "STOPPED" });
      const queued = await db.query(
        `INSERT INTO fusion_app.review_request
          (scope_id,generation_id,runtime_generation,manifest_hash,deployment_hash,block_number,block_hash,
            policy_version,request_id,action_digest,sender,payload,deadline)
         SELECT scope_id,generation_id,runtime_generation,manifest_hash,deployment_hash,block_number,block_hash,
            policy_version,$9,$10,$11,$12,statement_timestamp()+$13::integer*interval '1 millisecond'
         FROM fusion_app.review_checkpoint WHERE ${identity}
         RETURNING pg_notify('review_work','')`,
        [...binding(ctx), id, digest, sender, JSON.stringify(payload), timeout],
      );
      if (queued.rowCount !== 1) return err({ code: "STALE_BATCH" });
      try {
        while (!signal.aborted) {
          const result = await db.query(
            `SELECT result,expires_at FROM fusion_app.current_review WHERE scope_id=$1 AND generation_id=$2 AND request_id=$3
               AND action_digest=$4 AND block_hash=$5 AND sender IS NOT DISTINCT FROM $6`,
            [...key, digest, ctx.blockHash, sender],
          );
          if (signal.aborted) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) return err({ code: "READ_TIMEOUT" });
          const row = answer.safeParse(result.rows[0]);
          if (!row.success || result.rowCount !== 1) return err({ code: "STALE_BATCH" });
          if (row.data.result !== null) {
            const expiresAt = row.data.expires_at?.valueOf();
            if (!expiresAt || expiresAt <= Date.now()) return err({ code: "STALE_BATCH" });
            return ok({ result: row.data.result, expiresAt });
          }
          await wait(db, signal, Math.min(500, remaining));
        }
        return err({ code: "STOPPED" });
      } finally {
        await db.query(
          `DELETE FROM fusion_app.review_request WHERE scope_id=$1 AND generation_id=$2 AND request_id=$3
          RETURNING pg_notify('review_work','')`,
          key,
        );
      }
    } finally {
      await db.end();
    }
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "DATABASE_IO", reason: "REVIEW_FAILED" });
  } finally {
    inFlight.set(pool, (inFlight.get(pool) ?? 1) - 1);
  }
}
