import { err, ok } from "@fusion/catalog-contracts";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { Outcome } from "../model.js";
import type { Store } from "../database.js";
import type { CheckTask } from "../../../../packages/catalog-contracts/src/route-evidence.js";

const proof = z.object({ attempt: z.string().regex(/^[1-9]\d*$/) });
const request = z.object({ request_id: z.uuid() });

function wake(db: PoolClient, signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      db.off("notification", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    db.once("notification", finish);
  });
}

// Only a request to repeat the quotes crosses this boundary. The same
// ordered evidence supersedes background checks even when the answer fails.
// Subscribe before enqueue and reconcile after a lost notification.
export async function reviewRoute(store: Store, task: CheckTask): Promise<Outcome<string>> {
  if (store.signal.aborted) return err({ code: "STOPPED" });
  const params = [
    store.scopeId,
    store.generationId,
    task.id,
    task.revision,
    task.digest,
    task.fork.headHash,
    task.attempt,
  ];
  try {
    const db = await store.pool.connect();
    const controller = new AbortController();
    const signal = AbortSignal.any([store.signal, controller.signal]);
    const disconnected = () => controller.abort();
    db.on("error", disconnected);
    try {
      await db.query("LISTEN route_result");
      const deadline = Date.now() + 8_000;
      const inserted = await db.query(
        `INSERT INTO fusion_app.route_review AS q (job_id,revision,route_digest,block_hash)
         SELECT id,revision,route_digest,block_hash FROM fusion_app.checked_route
         WHERE scope_id=$1 AND generation_id=$2 AND id=$3 AND revision=$4 AND route_digest=$5
           AND block_hash=$6 AND attempt=$7 AND passing
         ON CONFLICT (job_id) DO UPDATE SET
           revision=excluded.revision,route_digest=excluded.route_digest,block_hash=excluded.block_hash,
           request_id=excluded.request_id,requested_at=excluded.requested_at,deadline=excluded.deadline
         WHERE q.deadline<=now() OR q.revision<>excluded.revision OR q.block_hash<>excluded.block_hash
         RETURNING request_id,pg_notify('route_work','')`,
        params,
      );
      const row = request.safeParse(inserted.rows[0]);
      if (!row.success) return err({ code: "STALE_BATCH" });
      try {
        while (!signal.aborted) {
          const found = await db.query(
            `SELECT attempt FROM fusion_app.checked_route WHERE scope_id=$1 AND generation_id=$2
               AND id=$3 AND revision=$4 AND route_digest=$5 AND block_hash=$6
               AND attempt>$7 AND request_id=$8 AND checked_at IS NOT NULL`,
            [...params, row.data.request_id],
          );
          const result = proof.safeParse(found.rows[0]);
          if (result.success && !signal.aborted && Date.now() < deadline) return ok(result.data.attempt);
          if (Date.now() >= deadline) break;
          await wake(db, signal, Math.min(500, deadline - Date.now()));
        }
        return err({ code: signal.aborted ? "STOPPED" : "READ_TIMEOUT" });
      } finally {
        await db.query("DELETE FROM fusion_app.route_review WHERE job_id=$1 AND request_id=$2", [
          task.id,
          row.data.request_id,
        ]);
      }
    } finally {
      db.off("error", disconnected);
      // Never put a LISTEN connection back into the general pool.
      db.release(true);
    }
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "DATABASE_IO", reason: "ROUTE_REVIEW_FAILED" });
  }
}
