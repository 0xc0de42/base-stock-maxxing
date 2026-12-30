import {
  err,
  ok,
  routeRequestSchema,
  routeStatusSchema,
  type Option,
  type Result,
  type RouteRequest,
  type RouteStatus,
} from "@fusion/catalog-contracts";
import { z } from "zod";
import {
  localVerifier,
  registrationEvidence,
  verifierLeaseMs,
  type ForkProfile,
  type RegistrationEvidence,
  type VerifierReadiness,
} from "../../../../packages/catalog-contracts/src/fork-operations.js";
import { checkTask, type CheckTask } from "../../../../packages/catalog-contracts/src/route-evidence.js";
import { transaction, type Store } from "../database.js";
import { simulationVerifier } from "../fork-policy.js";
import { address, type Outcome } from "../model.js";
import { validateSavedRoute } from "./policy.js";
import { reviewRoute } from "./review.js";

const indexing = { status: "retry", reason: "INDEXING" } as const;
const unavailable = { status: "unavailable", reason: "INDEX_UNAVAILABLE" } as const;
const disabled = { status: "unavailable", reason: "REGISTRATION_DISABLED" } as const;
const wrong = { status: "unavailable", reason: "WRONG_DEPLOYMENT" } as const;
const context = z.object({ factory: address, executor: address, complete: z.boolean(), launched: z.boolean() });
const status = z.object({
  state: z.string(),
  valid_anchor: z.boolean(),
  failure_code: z.string().nullable(),
  status: z.string().nullable(),
  reason: z.string().nullable(),
  passing: z.boolean().nullable(),
  task: z.unknown(),
  launch: registrationEvidence.shape.launch,
  expires_at: z.date().nullable(),
});
type Pass = { task: CheckTask; launch: RegistrationEvidence["launch"]; expiresAtMs: number };
type Snapshot = Result<Pass, RouteStatus>;

function reason(status: "unavailable" | "retry", code: string | null): Snapshot {
  const parsed = routeStatusSchema.safeParse({ status, reason: code });
  return err(parsed.success ? parsed.data : indexing);
}

function interpret(value: unknown): Snapshot {
  const parsed = status.safeParse(value);
  if (!parsed.success) return err(indexing);
  const row = parsed.data;
  if (!row.valid_anchor) return err(indexing);
  if (row.state === "rejected") return reason("unavailable", row.failure_code);
  if (row.status === "failed") return reason("unavailable", row.reason);
  if (row.status === "unknown") return reason("retry", row.reason);
  const task = checkTask.safeParse(row.task);
  if (!task.success || !validateSavedRoute(task.data, task.data, task.data.fork.policy)) return err(indexing);
  if (!task.data.registration && !task.data.readiness) return err(disabled);
  if (!row.passing || !row.expires_at || row.expires_at.valueOf() <= Date.now()) return err(indexing);
  return ok({ task: task.data, launch: row.launch, expiresAtMs: row.expires_at.valueOf() });
}

async function read(store: Store, request: RouteRequest): Promise<Snapshot> {
  if (!routeRequestSchema.safeParse(request).success) return err(wrong);
  const query = await transaction<Snapshot>(store, async (db) => {
    const params = [store.scopeId, store.generationId, request.token.toLowerCase()];
    const source = await db.query(
      `SELECT h.factory,h.executor,coalesce(c.complete AND c.through_block=c.pin_number,false) AS complete,
         EXISTS(SELECT 1 FROM fusion_app.covered_launch l WHERE l.scope_id=h.scope_id
           AND l.generation_id=h.generation_id AND l.token=$3) AS launched
       FROM fusion_app.route_execution h LEFT JOIN chain_v1.route_coverage c
         ON c.scope_id=h.scope_id AND c.generation_id=h.generation_id AND c.stream_id='base'
         AND c.pin_hash=h.pin_hash AND c.pin_number=h.pin_number
       WHERE h.scope_id=$1 AND h.generation_id=$2`,
      params,
    );
    const binding = context.safeParse(source.rows[0]);
    if (source.rowCount !== 1 || !binding.success) return ok(err(indexing));
    const { factory, executor, complete, launched } = binding.data;
    if (factory !== request.factory.toLowerCase() || executor !== request.executor.toLowerCase()) return ok(err(wrong));
    if (!launched) return ok(err(complete ? { status: "unavailable", reason: "NO_LAUNCH" } : indexing));
    const row = await db.query(
      `SELECT j.state,j.valid_anchor,j.failure_code,j.launch,c.status,c.reason,c.passing,
         c.task || jsonb_build_object('attempt',c.attempt::text) AS task,
         least(c.head_expires_at,c.expires_at,CASE WHEN c.registration_id IS NULL THEN c.verifier_expires_at END) AS expires_at
       FROM fusion_app.route_job j LEFT JOIN fusion_app.checked_route c ON c.id=j.id AND c.revision=j.revision
       WHERE j.scope_id=$1 AND j.generation_id=$2 AND j.token=$3`,
      params,
    );
    return ok(row.rowCount === 1 ? interpret(row.rows[0]) : err(indexing));
  });
  return query.kind === "ok" ? query.value : err(unavailable);
}

function ready(task: CheckTask): RouteStatus {
  return { status: "ready", block: task.blockNumber, hash: task.fork.headHash };
}

// This operation issues SELECTs only. No work, signer or submission callback
// is available from the public status path.
export async function routeStatus(store: Store, request: RouteRequest): Promise<RouteStatus> {
  const result = await read(store, request);
  if (result.kind === "error") return result.error;
  const { task } = result.value;
  return task.registration ? ready(task) : { status: "registration_required" };
}

export type Recheck = (token: string, signal: AbortSignal) => Promise<Outcome<string>>;

// Shared by the local worker and the legacy authenticated handler. Even
// this function cannot submit. The caller owns the separate launcher client.
export async function selectRoute(
  store: Store,
  request: RouteRequest,
  recheck?: Recheck,
): Promise<Result<RegistrationEvidence, RouteStatus>> {
  const prior = await read(store, request);
  if (prior.kind === "error") return prior;
  const first = prior.value.task;
  const review = recheck ? await recheck(first.token, store.signal) : await reviewRoute(store, first);
  if (review.kind === "error" || store.signal.aborted) return err(indexing);
  const current = await read(store, request);
  if (current.kind === "error") return current;
  const { task, launch, expiresAtMs } = current.value;
  if (
    task.attempt !== review.value ||
    BigInt(task.attempt) <= BigInt(first.attempt) ||
    task.id !== first.id ||
    task.revision !== first.revision ||
    task.fork.headHash !== first.fork.headHash ||
    task.digest !== first.digest ||
    launch.eventId !== prior.value.launch.eventId
  )
    return err(indexing);
  if (task.registration) return err(ready(task));
  const { fork, token, issuer, route, digest, attestationPositionId: positionId } = task;
  const evidence = registrationEvidence.safeParse({
    fork,
    launch,
    token,
    issuer,
    route,
    digest,
    positionId,
    expiresAtMs,
  });
  return evidence.success ? ok(evidence.data) : err(indexing);
}

export function updateVerifier(
  store: Store,
  expected: ForkProfile,
  observed: Option<VerifierReadiness>,
): Promise<Outcome<void>> {
  return transaction(store, async (db) => {
    if (store.scopeId !== expected.scopeId || store.generationId !== expected.generationId)
      return err({ code: "INVALID_HEAD" });
    const params = [store.scopeId, store.generationId, JSON.stringify(expected)];
    const binding = {
      fork: expected,
      implementation: "LocalClankerVaultExecution",
      policy: expected.policy ?? 1,
      verifier: localVerifier,
    };
    if (
      observed.kind === "none" ||
      expected.profile === "demo" ||
      simulationVerifier(binding, observed.value, Date.now()).kind === "error" ||
      observed.value.expiresAtMs - observed.value.observedAtMs > verifierLeaseMs
    ) {
      await db.query(
        `DELETE FROM fusion_app.verifier_readiness WHERE scope_id=$1 AND generation_id=$2
        AND evidence->'binding'->'fork'=$3::jsonb`,
        params,
      );
      return ok(undefined);
    }
    const { observedAtMs, expiresAtMs } = observed.value;
    const result = await db.query(
      `INSERT INTO fusion_app.verifier_readiness AS v (scope_id,generation_id,observed_at,expires_at,evidence)
       SELECT scope_id,generation_id,$4,$5,$6 FROM fusion_app.route_execution
         WHERE scope_id=$1 AND generation_id=$2 AND fork=$3::jsonb
       ON CONFLICT (scope_id,generation_id) DO UPDATE SET observed_at=excluded.observed_at,
         expires_at=excluded.expires_at,evidence=excluded.evidence WHERE v.observed_at<=excluded.observed_at
       RETURNING pg_notify('route_work','')`,
      [...params, new Date(observedAtMs), new Date(expiresAtMs), JSON.stringify(observed.value)],
    );
    return result.rowCount === 1 ? ok(undefined) : err({ code: "INVALID_HEAD" });
  });
}
