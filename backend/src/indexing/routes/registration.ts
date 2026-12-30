import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { z } from "zod";
import type { ExpectedDeployment } from "../config.js";
import { transaction } from "../database.js";
import type { IndexedContext } from "../features.js";
import type { ForkClient } from "../fork-client.js";
import { registerChecked } from "../handlers.js";
import { address, hash, type Outcome } from "../model.js";

const candidate = z.object({ token: address, route_digest: hash });
type Candidate = z.output<typeof candidate>;
const deployment =
  "scope_id=$1 AND generation_id=$2 AND instance_id=$3 AND deployment_hash=$4 AND executor=$5 AND policy_version=2";
const key = "scope_id,generation_id,instance_id,deployment_hash,executor,policy_version";
const identity = key + ",token,route_digest";

function binding({ fork }: IndexedContext) {
  return [fork.scopeId, fork.generationId, fork.instanceId, fork.deploymentHash, fork.executor];
}

// A queued entry is advisory. Only fresh source membership and a positive
// operator budget allow it to cross the submission boundary.
export function nextRegistration(ctx: IndexedContext): Promise<Outcome<Option<Candidate>>> {
  const { fork, store } = ctx;
  if (fork.profile !== "dev" || fork.policy !== 2 || fork.chainId !== 31337) return Promise.resolve(ok(none()));
  return transaction<Option<Candidate>>(store, async (db) => {
    const params = binding(ctx);
    await db.query(
      `UPDATE fusion_app.registration_queue q SET state='ready',updated_at=now()
 WHERE ${deployment} AND state<>'ready' AND EXISTS(
 SELECT 1 FROM fusion_app.ready_clanker c WHERE c.scope_id=q.scope_id AND c.generation_id=q.generation_id
 AND c.executor=q.executor AND c.policy_version=q.policy_version AND c.token=q.token AND c.route_digest=q.route_digest
 AND c.block_hash=$6)`,
      [...params, ctx.blockHash],
    );
    await db.query(
      `INSERT INTO fusion_app.registration_queue AS q (${identity},origin,evidence_hash)
 SELECT ${identity},origin,block_hash FROM fusion_app.registration_candidate WHERE ${deployment} AND block_hash=$6
 ON CONFLICT (${identity}) DO UPDATE SET origin=excluded.origin,evidence_hash=excluded.evidence_hash
 WHERE q.state='queued' AND (q.origin<>excluded.origin OR q.evidence_hash<>excluded.evidence_hash)`,
      [...params, ctx.blockHash],
    );
    const rows = await db.query(
      `SELECT token,route_digest FROM fusion_app.registration_queue q
 JOIN fusion_app.registration_candidate c USING(${identity})
 JOIN fusion_app.registration_control b USING(${key})
 WHERE ${deployment} AND q.state='queued' AND c.block_hash=$6 AND b.max_submissions>0
 AND NOT EXISTS(SELECT 1 FROM fusion_app.registration_queue WHERE ${deployment} AND state IN ('submitted','confirming'))
 AND b.max_submissions>(SELECT count(*) FROM fusion_app.registration_queue WHERE ${deployment} AND batch=b.batch)
 ORDER BY c.rank NULLS FIRST,q.updated_at,token LIMIT 1`,
      [...params, ctx.blockHash],
    );
    if (!rows.rowCount) return ok(none());
    const parsed = candidate.safeParse(rows.rows[0]);
    return parsed.success ? ok(some(parsed.data)) : err({ code: "INVALID_JOB" });
  });
}

export async function reserveRegistration(ctx: IndexedContext, job: Candidate): Promise<Outcome<boolean>> {
  const { fork, store } = ctx;
  if (fork.profile !== "dev" || fork.policy !== 2 || fork.chainId !== 31337) return ok(false);
  return transaction(store, async (db) => {
    // Serialize competing reservations. The persistent submitted state fences
    // later workers even after the database connection has been released.
    const locked = await db.query(
      `SELECT 1 FROM fusion_app.registration_control WHERE ${deployment} AND max_submissions>0`,
      binding(ctx),
    );
    if (!locked.rowCount) return ok(false);
    const result = await db.query(
      `UPDATE fusion_app.registration_queue q SET state='submitted',updated_at=now(),
 batch=(SELECT batch FROM fusion_app.registration_control WHERE ${deployment})
 WHERE ${deployment} AND token=$6 AND route_digest=$7 AND state='queued' AND evidence_hash=$8
 AND NOT EXISTS(SELECT 1 FROM fusion_app.registration_queue WHERE ${deployment} AND state IN ('submitted','confirming'))
 AND NOT EXISTS(SELECT 1 FROM fusion_app.review_request WHERE scope_id=$1 AND generation_id=$2 AND deadline>now())
 AND EXISTS(SELECT 1 FROM fusion_app.registration_candidate c JOIN fusion_app.registration_control b USING(${key})
 WHERE ${deployment} AND c.token=$6 AND c.route_digest=$7 AND c.block_hash=$8 AND c.origin=q.origin
 AND b.max_submissions>(SELECT count(*) FROM fusion_app.registration_queue WHERE ${deployment} AND batch=b.batch))`,
      [...binding(ctx), job.token, job.route_digest, ctx.blockHash],
    );
    return ok(result.rowCount === 1);
  });
}

export async function registerNext(
  ctx: IndexedContext,
  expected: ExpectedDeployment,
  launcher: ForkClient,
): Promise<Outcome<void>> {
  const next = await nextRegistration(ctx);
  if (next.kind === "error") return next;
  if (next.value.kind === "none") return ok(undefined);
  const job = next.value.value;
  const { chainId, factory, executor } = ctx.fork;
  let reserved = false;
  const status = await registerChecked(
    ctx,
    expected,
    launcher,
    { chainId, factory, executor, token: job.token },
    async (digest) => {
      if (digest !== job.route_digest) return false;
      const result = await reserveRegistration(ctx, job);
      reserved = result.kind === "ok" && result.value;
      return reserved;
    },
  );
  if (!reserved) return ok(undefined);
  // Ambiguous replies stay fenced until the launcher journal settles and
  // the indexed registration has fresh two-way evidence.
  const state =
    status.status === "ready"
      ? "confirming"
      : status.status === "retry" && status.submission === "not_attempted"
        ? "queued"
        : status.status === "unavailable"
          ? "rejected"
          : "submitted";
  return transaction(ctx.store, async (db) => {
    await db.query(
      `UPDATE fusion_app.registration_queue SET state=$8,updated_at=now(),batch=CASE WHEN $8='queued' THEN NULL ELSE batch END
 WHERE ${deployment} AND token=$6 AND route_digest=$7 AND state='submitted' AND evidence_hash=$9`,
      [...binding(ctx), job.token, job.route_digest, state, ctx.blockHash],
    );
    return ok(undefined);
  });
}
