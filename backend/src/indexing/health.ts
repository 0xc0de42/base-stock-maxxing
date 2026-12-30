import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { fork } from "../../../packages/catalog-contracts/src/fork-operations.js";
import type { PublicRuntime } from "../../../packages/fusion-read/src/publicRuntime.js";
import type { ExpectedDeployment } from "./config.js";
import { consumerKey, transaction, type Store } from "./database.js";
import type { IndexedContext } from "./features.js";
import type { RouteProgress } from "./launches.js";
import { hash, uint, type Outcome } from "./model.js";

interface Coverage {
  readonly execution: { number: number; hash: string; verifiedAtMs: number };
  readonly local: Option<{ fromBlock: number; throughBlock: number; throughHash: string }>;
  readonly scheduled: Option<{ throughBlock: number; reconciledAtMs: number }>;
  readonly base: Option<{ fromBlock: number; throughBlock: number; complete: boolean }>;
}

export interface IndexedStatus {
  readonly runtime: PublicRuntime;
  readonly indexGeneration: string;
  readonly coverage: Coverage;
  readonly capabilities: { routeCheck: true; routeRegistration: boolean };
  readonly routes?:
    | { status: "observed"; progress: RouteProgress }
    | { status: "unavailable"; code: "COVERAGE_GAP" | "INDEX_UNAVAILABLE" };
  readonly jobs?: { oldestPendingBlock: Option<number>; failures: number };
}
export type Unavailable = { code: "FORK_UNAVAILABLE" | "INDEX_UNAVAILABLE" } | { code: "INDEXING"; coverage: Coverage };

interface VerifiedHead extends IndexedStatus {
  readonly context: IndexedContext;
}

const number = uint.transform(Number).pipe(z.int().positive());
const at = z.date().transform((date) => date.getTime());
const row = z.object({
  block_number: number,
  block_hash: hash,
  block_timestamp: number,
  verified_at: at,
  from_block: number.nullable(),
  through_block: number.nullable(),
  through_hash: hash.nullable(),
  scheduled: number.nullable(),
  reconciled_at: at.nullable(),
  scheduled_here: z.boolean(),
  base_from: number.nullable(),
  base_through: number.nullable(),
  base_complete: z.boolean().nullable(),
  deployment_matches: z.boolean(),
  fork: fork.nullable(),
  verifier: z.boolean(),
});

function progress(record: z.output<typeof row>): Coverage {
  const r = record;
  return {
    execution: { number: r.block_number, hash: r.block_hash, verifiedAtMs: r.verified_at },
    local:
      r.from_block !== null && r.through_block !== null && r.through_hash !== null
        ? some({ fromBlock: r.from_block, throughBlock: r.through_block, throughHash: r.through_hash })
        : none(),
    scheduled:
      r.scheduled !== null && r.reconciled_at !== null
        ? some({ throughBlock: r.scheduled, reconciledAtMs: r.reconciled_at })
        : none(),
    base:
      r.base_from !== null && r.base_through !== null && r.base_complete !== null
        ? some({ fromBlock: r.base_from, throughBlock: r.base_through, complete: r.base_complete })
        : none(),
  };
}

// Read only scoped views and the consumer's completed boundary. Expiry is
// measured from verification time, never from the timestamp of a quiet fork.
// Base can lag independently without hiding the verified local deployment.
export async function verifiedHead(
  store: Store,
  expected: ExpectedDeployment,
): Promise<Result<VerifiedHead, Unavailable>> {
  const { runtime } = expected;
  const { pin, manifest } = runtime;
  const { factory, executor, implementation } = manifest.contracts;
  const read = await transaction(store, async (db) => {
    const result = await db.query(
      `SELECT h.block_number,h.block_hash,h.block_timestamp,h.verified_at,
              s.from_block,s.through_block,s.through_hash,c.through_block AS scheduled,c.reconciled_at,
              coalesce(c.through_block=h.block_number AND c.through_hash=h.block_hash
                AND c.partial_block IS NULL AND c.reconciled_at BETWEEN now()-interval '120 seconds' AND now(),
                false) AS scheduled_here,
              l.from_block AS base_from,l.through_block AS base_through,
              l.complete AND l.through_block=h.pin_number AS base_complete,
              coalesce(b.implementation=$13 AND b.settlement_token=$14 AND f.deployment_block=$12
                AND a.through_hash=h.deployment_hash,false) AS deployment_matches,
              r.fork, v.evidence IS NOT NULL AS verifier
       FROM chain_ops.active_head h
       LEFT JOIN chain_v1.stream_head s ON s.scope_id=h.scope_id AND s.generation_id=h.generation_id
         AND s.stream_id='local'
       LEFT JOIN chain_v1.source f ON f.scope_id=h.scope_id AND f.generation_id=h.generation_id
         AND f.stream_id='local' AND f.source_id=h.factory
       LEFT JOIN chain_v1.factory_binding b ON b.scope_id=f.scope_id AND b.generation_id=f.generation_id
         AND b.stream_id=f.stream_id AND b.source_id=f.source_id
       LEFT JOIN chain_v1.checkpoint a ON a.scope_id=f.scope_id AND a.generation_id=f.generation_id
         AND a.stream_id=f.stream_id AND a.through_block=f.deployment_block
       LEFT JOIN fusion_app.route_execution r ON r.scope_id=h.scope_id AND r.generation_id=h.generation_id
       LEFT JOIN fusion_app.consumer_cursor c ON c.scope_id=h.scope_id AND c.generation_id=h.generation_id
         AND c.stream_id='local' AND c.consumer='fusion'
       LEFT JOIN chain_v1.route_coverage l ON l.scope_id=h.scope_id AND l.generation_id=h.generation_id
         AND l.stream_id='base' AND l.pin_number=h.pin_number AND l.pin_hash=h.pin_hash
       LEFT JOIN fusion_app.verifier_readiness v ON v.scope_id=h.scope_id AND v.generation_id=h.generation_id
         AND v.evidence->'binding'->'fork'=r.fork AND v.observed_at<=now() AND v.expires_at>now() AND h.profile<>'demo'
       WHERE h.scope_id=$1 AND h.generation_id=$2 AND h.chain_id=31337 AND h.profile=$3
         AND h.runtime_generation=$4 AND h.manifest_hash=$5 AND h.instance_id=$6
         AND h.pin_number=$7 AND h.pin_hash=$8 AND h.deployment_hash=$9
         AND h.factory=$10 AND h.executor=$11 AND h.block_number >= $12
         AND h.verified_at>clock_timestamp()-interval '30 seconds' AND h.expires_at>clock_timestamp()`,
      [
        store.scopeId,
        store.generationId,
        expected.profile,
        runtime.generation,
        expected.manifestHash,
        expected.instanceId,
        pin.blockNumber,
        pin.blockHash,
        expected.deploymentHash,
        factory.toLowerCase(),
        executor.toLowerCase(),
        manifest.deploymentBlock,
        implementation.toLowerCase(),
        manifest.settlementToken.toLowerCase(),
      ],
    );
    const parsed = z.array(row).max(1).safeParse(result.rows);
    return parsed.success ? ok(parsed.data) : err({ code: "INVALID_HEAD" });
  });
  if (read.kind === "error") return err({ code: "INDEX_UNAVAILABLE" });
  const [head] = read.value;
  if (!head) return err({ code: "FORK_UNAVAILABLE" });
  const coverage = progress(head);
  if (head.through_block !== head.block_number) return err({ code: "INDEXING", coverage });
  if (!head.deployment_matches || !head.fork || head.through_hash !== head.block_hash)
    return err({ code: "FORK_UNAVAILABLE" });
  if (!head.scheduled_here) return err({ code: "INDEXING", coverage });
  return ok({
    runtime,
    indexGeneration: store.generationId,
    coverage,
    capabilities: { routeCheck: true, routeRegistration: head.verifier },
    context: {
      store,
      runtime,
      fork: head.fork,
      manifestHash: expected.manifestHash,
      blockNumber: head.block_number,
      blockHash: head.block_hash,
      blockTimestamp: head.block_timestamp,
    },
  });
}

const jobs = z.object({
  oldestPendingBlock: uint.transform(Number).pipe(z.int().positive()).nullable(),
  failures: uint.transform(Number).pipe(z.int().nonnegative()),
});

/** Keep the optional job backlog out of the admission check used for every request. */
export function jobProgress(store: Store): Promise<Outcome<z.output<typeof jobs>>> {
  return transaction(store, async (db) => {
    const result = await db.query(
      `SELECT min(block_number) FILTER (WHERE state IN ('pending','running')) AS "oldestPendingBlock",
       count(*) FILTER (WHERE state='failed') AS failures
       FROM fusion_app.job WHERE ${consumerKey} AND state IN ('pending','running','failed')`,
      [store.scopeId, store.generationId],
    );
    const parsed = jobs.safeParse(result.rows[0]);
    return parsed.success ? ok(parsed.data) : err({ code: "INVALID_JOB" });
  });
}
