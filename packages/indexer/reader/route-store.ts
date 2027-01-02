import { isDeepStrictEqual } from "node:util";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { Pool } from "pg";
import { z } from "zod";
import { localVerifier, verifierLeaseMs } from "../../catalog-contracts/src/fork-operations.js";
import {
  checkResult,
  checkTask,
  inputResult,
  inputTask,
  type InputTask,
  type CheckTask,
  type InputResult,
  type CheckResult,
} from "../../catalog-contracts/src/route-evidence.js";
import type { StoreError } from "./store.js";

export type {
  InputTask,
  CheckTask,
  InputResult,
  CheckResult,
  V3Pool,
} from "../../catalog-contracts/src/route-evidence.js";
export type { StoreError } from "./store.js";
export interface RouteStore {
  readonly scopeId: string;
  readonly generationId: string;
  readonly pool: Pool;
  readonly signal: AbortSignal;
}
type Stored<T> = Result<T, StoreError>;
const stale = err({ code: "STALE_PROOF" } as const);
const invalid = err({ code: "INVALID_BINDING" } as const);

async function database<T>(store: RouteStore, run: () => Promise<Stored<T>>): Promise<Stored<T>> {
  if (store.signal.aborted) return stale;
  try {
    return await run();
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "READER_DATABASE_IO" });
  }
}

function claimed<T>(schema: z.ZodType<T>, rows: unknown): Stored<Option<T>> {
  const parsed = z
    .array(z.object({ task: schema }))
    .max(1)
    .safeParse(rows);
  if (!parsed.success) return invalid;
  const row = parsed.data[0];
  return ok(row ? some(row.task) : none());
}

// The reader leases only its own observations. Conflict guards prevent a
// concurrent claim from replacing another worker's live lease or completion.
export function claimRouteInput(store: RouteStore): Promise<Stored<Option<InputTask>>> {
  return database(store, async () => {
    const result = await store.pool.query(
      `WITH due AS (
        SELECT t.*,i.attempt AS previous FROM chain_ops.pending_route_input t
        LEFT JOIN chain_ops.clanker_rank r ON r.scope_id=t.scope_id AND r.generation_id=t.generation_id AND r.token=t.task->>'token'
        LEFT JOIN chain_ops.route_input i ON i.job_id=t.id
        WHERE t.scope_id=$1 AND t.generation_id=$2 AND
          (i.revision IS DISTINCT FROM t.revision OR i.registration_id IS DISTINCT FROM t.registration_id
           OR i.block_hash<>t.block_hash OR coalesce(i.lease_expires_at,i.retry_at,now())<=now())
        ORDER BY (i.attempt IS NOT NULL),r.rank NULLS LAST,i.attempt,t.id LIMIT 1
      ), leased AS (
        INSERT INTO chain_ops.route_input AS i
          (job_id,revision,registration_id,block_number,block_hash,attempt,lease_expires_at)
        SELECT id,revision,registration_id,block_number,block_hash,nextval('chain_ops.route_attempt'),
          clock_timestamp()+interval '30 seconds' FROM due
        ON CONFLICT (job_id) DO UPDATE SET
          revision=excluded.revision,registration_id=excluded.registration_id,block_number=excluded.block_number,
          block_hash=excluded.block_hash,attempt=excluded.attempt,lease_expires_at=excluded.lease_expires_at,
          result=NULL,retry_at=NULL
        WHERE i.attempt=(SELECT previous FROM due) AND
          (i.revision<>excluded.revision OR i.registration_id IS DISTINCT FROM excluded.registration_id
            OR i.block_hash<>excluded.block_hash OR i.lease_expires_at<=now() OR i.retry_at<=now())
        RETURNING attempt
      )
      SELECT task || jsonb_build_object('attempt',attempt::text) AS task FROM due,leased`,
      [store.scopeId, store.generationId],
    );
    return claimed(inputTask, result.rows);
  });
}

export function completeRouteInput(
  store: RouteStore,
  task: InputTask,
  observation: InputResult,
): Promise<Stored<void>> {
  return database(store, async () => {
    const parsed = inputResult.safeParse(observation);
    if (!parsed.success || !inputTask.safeParse(task).success) return invalid;
    const result = await store.pool.query(
      `UPDATE chain_ops.route_input i SET result=$7::jsonb,lease_expires_at=NULL,
        retry_at=CASE WHEN $7::jsonb->>'kind'='unknown' THEN clock_timestamp()+interval '5 seconds' END
       FROM chain_ops.pending_route_input t
       WHERE t.scope_id=$1 AND t.generation_id=$2 AND t.id=$3 AND t.revision=$4 AND t.block_hash=$5
         AND i.job_id=t.id AND i.revision=t.revision AND i.attempt=$6 AND i.block_hash=t.block_hash
         AND i.registration_id IS NOT DISTINCT FROM t.registration_id AND i.lease_expires_at>clock_timestamp()
       RETURNING pg_notify('route_result','')`,
      [
        store.scopeId,
        store.generationId,
        task.id,
        task.revision,
        task.fork.headHash,
        task.attempt,
        JSON.stringify(parsed.data),
      ],
    );
    return result.rowCount === 1 ? ok(undefined) : stale;
  });
}

export function claimRouteCheck(store: RouteStore, token?: string): Promise<Stored<Option<CheckTask>>> {
  return database(store, async () => {
    const result = await store.pool.query(
      `WITH due AS (
        SELECT t.*,c.attempt AS previous FROM chain_ops.saved_route t
        LEFT JOIN chain_ops.clanker_rank r USING(scope_id,generation_id,token)
        LEFT JOIN chain_ops.route_check c ON c.job_id=t.id AND c.route_digest=t.route_digest AND c.block_hash=t.block_hash
        WHERE t.scope_id=$1 AND t.generation_id=$2 AND ($3::text IS NULL OR t.token=$3)
          AND (t.revision IS DISTINCT FROM c.revision OR t.registration_id IS DISTINCT FROM c.registration_id
            OR c.lease_expires_at<=now() OR (c.lease_expires_at IS NULL AND (
              $3 IS NOT NULL OR (t.request_id IS NOT NULL AND t.request_id IS DISTINCT FROM c.request_id)
              OR c.retry_at<=now() OR c.expires_at<=now()+interval '30 seconds'
              OR (c.reason='REGISTRATION_DISABLED' AND t.task->>'readiness' IS NOT NULL
                  AND c.checked_at<now()-interval '5 seconds'))))
        ORDER BY t.requested_at NULLS LAST,(t.registration_id IS NULL),r.rank NULLS LAST,c.expires_at NULLS LAST,c.attempt NULLS FIRST,t.id LIMIT 1
      ), leased AS (
        INSERT INTO chain_ops.route_check AS c
          (job_id,revision,route_digest,registration_id,block_number,block_hash,attempt,started_at,lease_expires_at,request_id)
        SELECT id,revision,route_digest,registration_id,block_number,block_hash,nextval('chain_ops.route_attempt'),
          statement_timestamp(),clock_timestamp()+interval '30 seconds',request_id FROM due
        ON CONFLICT (job_id,route_digest,block_hash) DO UPDATE SET
          revision=excluded.revision,registration_id=excluded.registration_id,
          attempt=excluded.attempt,started_at=excluded.started_at,lease_expires_at=excluded.lease_expires_at,
          request_id=excluded.request_id,checked_at=NULL,expires_at=NULL,retry_at=NULL,status=NULL,reason=NULL,
          buy=NULL,sale=NULL,liquidity=NULL,spot_usdc=NULL,token_decimals=NULL
        WHERE c.attempt=(SELECT previous FROM due) AND (c.lease_expires_at IS NULL OR c.lease_expires_at<=now()
          OR c.revision<>excluded.revision OR c.registration_id IS DISTINCT FROM excluded.registration_id)
        RETURNING attempt
      )
      SELECT task || jsonb_build_object('attempt',attempt::text) AS task FROM due,leased`,
      [store.scopeId, store.generationId, token?.toLowerCase() ?? null],
    );
    return claimed(checkTask, result.rows);
  });
}

function validPass(task: CheckTask, result: CheckResult): boolean {
  if (result.kind === "registered") return task.registration?.digest === task.digest && result.digest === task.digest;
  if (result.kind !== "simulated") return true;
  const { binding, observedAtMs, expiresAtMs } = result.readiness;
  return (
    !task.registration &&
    task.fork.profile !== "demo" &&
    binding.verifier === localVerifier &&
    isDeepStrictEqual(binding.fork, task.fork) &&
    isDeepStrictEqual(task.readiness, result.readiness) &&
    observedAtMs <= Date.now() &&
    expiresAtMs > Date.now() &&
    expiresAtMs - observedAtMs <= verifierLeaseMs
  );
}

export function completeRouteCheck(
  store: RouteStore,
  task: CheckTask,
  observation: CheckResult,
): Promise<Stored<void>> {
  return database(store, async () => {
    const parsed = checkResult.safeParse(observation);
    if (!parsed.success || !checkTask.safeParse(task).success || !validPass(task, parsed.data)) return invalid;
    const result = await store.pool.query(
      `UPDATE chain_ops.route_check c SET lease_expires_at=NULL,checked_at=statement_timestamp(),
        status=$8::jsonb->>'kind',reason=$8::jsonb->>'reason',
        buy=($8::jsonb->>'buy')::numeric,sale=($8::jsonb->>'sale')::numeric,liquidity=($8::jsonb->>'liquidity')::numeric,
        spot_usdc=($8::jsonb->>'spotUsdc')::numeric,token_decimals=($8::jsonb->>'tokenDecimals')::smallint,
        expires_at=CASE WHEN $8::jsonb->>'kind' IN ('registered','simulated')
          THEN c.started_at+interval '120 seconds' END,
        retry_at=CASE WHEN $8::jsonb->>'kind'='unknown' THEN clock_timestamp()+interval '5 seconds' END
       FROM chain_ops.saved_route t
       WHERE t.scope_id=$1 AND t.generation_id=$2 AND t.id=$3 AND t.revision=$4 AND t.block_hash=$5
         AND t.route_digest=$7 AND c.job_id=t.id AND c.revision=t.revision AND c.attempt=$6
         AND c.route_digest=t.route_digest AND c.block_hash=t.block_hash AND c.block_number=t.block_number
         AND c.registration_id IS NOT DISTINCT FROM t.registration_id AND c.lease_expires_at>clock_timestamp()
         AND (c.request_id IS NULL OR c.request_id=t.request_id)
         AND ($8::jsonb->>'kind'<>'simulated' OR t.task->>'readiness' IS NOT NULL)
       RETURNING pg_notify('route_result','')`,
      [
        store.scopeId,
        store.generationId,
        task.id,
        task.revision,
        task.fork.headHash,
        task.attempt,
        task.digest,
        JSON.stringify(parsed.data),
      ],
    );
    return result.rowCount === 1 ? ok(undefined) : stale;
  });
}
