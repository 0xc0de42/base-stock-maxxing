import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { AbiCoder } from "ethers/abi";
import { keccak256 } from "ethers/crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { registrationEvidence } from "../../../../packages/catalog-contracts/src/fork-operations.js";
import { inputResult, launchFacts } from "../../../../packages/catalog-contracts/src/route-evidence.js";
import { transaction, type Store } from "../database.js";
import { hash, uint, type Outcome, type Scope } from "../model.js";
import { buildRoute } from "./policy.js";

const key = "scope_id=$1 AND generation_id=$2 AND stream_id='local' AND launch_stream_id='base'";
const scope = (store: Scope) => [store.scopeId, store.generationId];

// The launch drain can call this in its own cursor transaction. Reconciliation
// also covers deployments activated after the last launch in an idle window.
export async function scheduleRoutes(db: PoolClient, store: Scope, limit: number): Promise<number> {
  const reopened = await db.query(
    `WITH stale AS (
       SELECT id FROM fusion_app.route_job WHERE ${key} AND
         ((state IN ('completed','rejected') AND NOT valid_anchor) OR (state='running' AND (NOT same_source OR NOT (reusable OR has_input))))
       ORDER BY id LIMIT $3
     )
     UPDATE fusion_app.resolve_route j SET state='waiting',attempts=0,revision=gen_random_uuid(),
       lease_token=NULL,lease_expires_at=NULL,discovery_number=NULL,discovery_hash=NULL,
       source_registration_id=NULL,failure_code=NULL
     FROM stale WHERE j.id=stale.id`,
    [...scope(store), limit],
  );
  const columns = `scope_id,generation_id,stream_id,launch_stream_id,event_id,token,issuer,version,launch,facts,
    factory,executor,policy_version,runtime_generation,manifest_hash,deployment_hash,instance_id,pin_hash`;
  const inserted = await db.query(
    `INSERT INTO fusion_app.resolve_route (${columns},epochs)
     SELECT ${columns},epochs FROM fusion_app.route_target t
     LEFT JOIN chain_ops.clanker_rank r USING(scope_id,generation_id,token)
     WHERE ${key} AND NOT EXISTS (
       SELECT 1 FROM fusion_app.resolve_route j WHERE (j.scope_id,j.generation_id,j.stream_id,j.launch_stream_id,
         j.event_id,j.token,j.factory,j.executor,j.policy_version,j.runtime_generation,j.manifest_hash,j.deployment_hash,
         j.instance_id,j.pin_hash)=(t.scope_id,t.generation_id,t.stream_id,t.launch_stream_id,
         t.event_id,t.token,t.factory,t.executor,t.policy_version,t.runtime_generation,t.manifest_hash,t.deployment_hash,
         t.instance_id,t.pin_hash))
     ORDER BY r.rank NULLS LAST,event_id LIMIT $3 ON CONFLICT DO NOTHING`,
    [...scope(store), limit],
  );
  const count = (inserted.rowCount ?? 0) + (reopened.rowCount ?? 0);
  if (count) await db.query("SELECT pg_notify('route_work','')");
  return count;
}

const lease = z.object({ id: uint, lease_token: z.uuid() });
type Lease = z.output<typeof lease>;
export function claimResolution(store: Store): Promise<Outcome<Option<Lease>>> {
  return transaction<Option<Lease>>(store, async (db) => {
    const result = await db.query(
      `WITH due AS (
        SELECT w.id,w.epochs,w.registration_id FROM fusion_app.route_job w
        JOIN fusion_app.resolve_route j USING (id)
        LEFT JOIN chain_ops.clanker_rank r ON r.scope_id=w.scope_id AND r.generation_id=w.generation_id AND r.token=w.token
        WHERE w.scope_id=$1 AND w.generation_id=$2 AND (w.reusable OR w.has_input)
          AND (j.state='waiting' OR (j.state='running' AND j.lease_expires_at<=clock_timestamp()))
        ORDER BY j.attempts,r.rank NULLS LAST,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE fusion_app.resolve_route j SET state='running',attempts=j.attempts+1,lease_token=gen_random_uuid(),
        lease_expires_at=clock_timestamp()+interval '10 seconds',source_registration_id=due.registration_id,epochs=due.epochs
      FROM due WHERE j.id=due.id RETURNING j.id,j.lease_token`,
      scope(store),
    );
    if (!result.rowCount) return ok(none());
    const row = lease.safeParse(result.rows[0]);
    return row.success ? ok(some(row.data)) : err({ code: "INVALID_JOB" });
  });
}

const work = z.object({
  launch: registrationEvidence.shape.launch,
  facts: launchFacts,
  policy_version: z.literal([1, 2]),
  reusable: z.boolean(),
  input: z.unknown(),
  discovery_number: uint,
  discovery_hash: hash,
});

export function finishResolution(store: Store, current: Lease): Promise<Outcome<void>> {
  return transaction(store, async (db) => {
    const params = [...scope(store), current.id, current.lease_token];
    const source = await db.query(
      `SELECT w.launch,w.policy_version,w.facts || jsonb_build_object('registration',w.registration) AS facts,
        w.reusable,w.input,CASE WHEN w.reusable THEN w.block_number ELSE w.input_number END AS discovery_number,
        CASE WHEN w.reusable THEN w.block_hash ELSE w.input_hash END AS discovery_hash
       FROM fusion_app.route_job w JOIN fusion_app.resolve_route j USING (id)
       WHERE w.scope_id=$1 AND w.generation_id=$2 AND w.id=$3 AND j.lease_token=$4 AND w.same_source
         AND j.state='running' AND j.lease_expires_at>clock_timestamp() AND (w.reusable OR w.has_input)
       FOR UPDATE OF j`,
      params,
    );
    if (source.rowCount !== 1) return err({ code: "STALE_LEASE" });
    const parsed = work.safeParse(source.rows[0]);
    if (!parsed.success) return err({ code: "INVALID_JOB" });
    const { launch, facts, reusable, input, discovery_number, discovery_hash } = parsed.data;
    const eventId = keccak256(
      AbiCoder.defaultAbiCoder().encode(
        ["string", "bytes32", "bytes32", "address", "uint256"],
        [store.scopeId, launch.blockHash, launch.transactionHash, facts.issuer, launch.logIndex],
      ),
    );
    if (eventId !== launch.eventId) return err({ code: "INVALID_JOB" });
    const row = reusable ? null : inputResult.safeParse(input);
    if (row && !row.success) return err({ code: "INVALID_JOB" });
    const factsInput = row?.data ?? null;
    if (factsInput?.kind === "unknown") return err({ code: "INVALID_JOB" });
    const path = buildRoute(facts, factsInput, parsed.data.policy_version);
    const updated = await db.query(
      `UPDATE fusion_app.resolve_route SET state=$5,failure_code=$6,lease_token=NULL,
       lease_expires_at=NULL,discovery_number=$7,discovery_hash=$8
       WHERE ${key} AND id=$3 AND lease_token=$4 AND lease_expires_at>clock_timestamp()`,
      [
        ...params,
        path.kind === "ok" ? "completed" : "rejected",
        path.kind === "error" ? path.error : null,
        discovery_number,
        discovery_hash,
      ],
    );
    if (updated.rowCount !== 1) return err({ code: "STALE_LEASE" });
    if (path.kind === "ok") {
      const { route, digest, attestationPositionId, poolRefs } = path.value;
      const saved = await db.query(
        `INSERT INTO fusion_app.token_route AS p (job_id,revision,issuer,route,route_digest,attestation_position_id,
           pool_refs,source_kind,discovery_number,discovery_hash)
         SELECT id,revision,issuer,$2,$3,$4,$5,
           CASE WHEN source_registration_id IS NULL THEN 'discovery' ELSE 'registration' END,
           discovery_number,discovery_hash FROM fusion_app.resolve_route WHERE id=$1
         ON CONFLICT (job_id) DO UPDATE SET revision=excluded.revision,issuer=excluded.issuer,route=excluded.route,
           route_digest=excluded.route_digest,attestation_position_id=excluded.attestation_position_id,
           pool_refs=excluded.pool_refs,source_kind=excluded.source_kind,discovery_number=excluded.discovery_number,
           discovery_hash=excluded.discovery_hash WHERE p.revision<>excluded.revision`,
        [current.id, JSON.stringify(route), digest, attestationPositionId, poolRefs],
      );
      if (saved.rowCount !== 1) return err({ code: "STALE_LEASE" });
      await db.query("SELECT pg_notify('route_work','')");
    }
    return ok(undefined);
  });
}

export async function resolveRoutes(store: Store, limit = 32): Promise<Outcome<number>> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) return err({ code: "INVALID_OPTIONS" });
  const scheduled = await transaction(store, async (db) => ok(await scheduleRoutes(db, store, limit)));
  if (scheduled.kind === "error") return scheduled;
  let completed = 0;
  while (completed < limit) {
    const claim = await claimResolution(store);
    if (claim.kind === "error") return claim;
    if (claim.value.kind === "none") break;
    const result = await finishResolution(store, claim.value.value);
    if (result.kind === "error") return result;
    completed++;
  }
  return ok(completed);
}
