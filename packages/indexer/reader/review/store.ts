import { err, ok, uint256Schema, type NestedSimulation } from "@fusion/catalog-contracts";
import type { Pool } from "pg";
import { z } from "zod";
import {
  maxChildChecks,
  reviewDigest,
  reviewPayload,
  type ChildAnswers,
} from "../../../catalog-contracts/src/nested-review.js";
import { blockHash, contractAddress } from "../../src/sources.js";
import type { ReaderConfig } from "../manifest.js";
import type { Proof } from "./rpc.js";
import { database } from "../store.js";

const positive = uint256Schema.transform(BigInt).pipe(z.bigint().positive().max(BigInt(Number.MAX_SAFE_INTEGER)));
const request = z
  .object({
    request_id: z.uuid(),
    action_digest: blockHash,
    block_number: positive,
    block_timestamp: positive,
    block_hash: blockHash,
    deadline: z.date(),
    sender: contractAddress.nullable(),
    payload: reviewPayload,
  })
  .refine(({ sender, payload, block_hash }) =>
    payload.kind === "child"
      ? sender === null
      : sender === payload.action.sender.toLowerCase() && block_hash === payload.action.blockHash,
  );
export type Review = z.output<typeof request>;
const candidate = z.object({
  vault: contractAddress,
  supply: uint256Schema.transform(BigInt),
  assets: z.array(contractAddress).min(1).max(10),
});

export function reviewStore(config: ReaderConfig, pool: Pool) {
  const [active] = config.manifest.sources;
  const identity = [
    config.scopeId,
    config.generationId,
    config.manifest.runtimeGeneration,
    config.manifestHash,
    active.anchorHash,
    active.contracts.factory,
    active.issuanceModel === "clanker-vault" ? active.routePolicyVersion : null,
  ];
  const bound = `q.scope_id=$1 AND q.generation_id=$2 AND q.runtime_generation=$3
    AND q.manifest_hash=$4 AND q.deployment_hash=$5 AND q.factory=$6 AND q.policy_version=$7`;

  function pending() {
    return database(async () => {
      await pool.query("DELETE FROM chain_ops.review_result WHERE expires_at<=now()");
      const ready = await pool.query("SELECT to_regclass('chain_ops.pending_review') IS NOT NULL AS ready");
      const tasks: Review[] = [];
      if (ready.rows[0]?.ready !== true) return ok(tasks);
      const rows = await pool.query(
        `SELECT q.request_id,q.action_digest,q.block_number,q.block_timestamp,q.block_hash,q.deadline,q.sender,q.payload
         FROM chain_ops.pending_review q
         WHERE ${bound} AND NOT EXISTS(SELECT 1 FROM chain_ops.review_result r
           WHERE r.scope_id=q.scope_id AND r.generation_id=q.generation_id AND r.request_id=q.request_id)
         ORDER BY q.requested_at LIMIT 16`,
        identity,
      );
      for (const raw of rows.rows) {
        const parsed = request.safeParse(raw);
        if (parsed.success && parsed.data.action_digest === (await reviewDigest(parsed.data.payload)))
          tasks.push(parsed.data);
      }
      return ok(tasks);
    });
  }

  function children(task: Review) {
    return database(async () => {
      const targets = task.payload.kind === "child" ? task.payload.candidates.map(({ child }) => child) : [];
      const rows = await pool.query(
        `SELECT b.vault,s.supply,b.assets FROM chain_v1.vault_binding b
          JOIN chain_v1.portfolio p USING (scope_id,generation_id,stream_id,vault,source_id,creation_event_id)
          JOIN chain_v1.vault_state s USING (scope_id,generation_id,stream_id,vault)
          JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
          WHERE b.scope_id=$1 AND b.generation_id=$2 AND b.stream_id='local'
            AND b.vault=ANY($3::text[]) AND b.version=5 AND b.source_id=$4 AND p.factory=$4 AND p.token=b.vault
            AND b.implementation=$5 AND b.settlement_token=$6 AND b.binding_block<=$7
            AND c.through_block=b.binding_block AND c.through_hash=b.binding_hash
            AND b.assets=ARRAY(SELECT a.asset FROM chain_v1.vault_asset a
              WHERE a.scope_id=b.scope_id AND a.generation_id=b.generation_id AND a.stream_id='local'
                AND a.vault=b.vault AND a.child_vault IS NULL ORDER BY a.asset_index)`,
        [
          config.scopeId,
          config.generationId,
          targets,
          active.contracts.factory,
          active.contracts.implementation,
          active.settlementToken,
          task.block_number,
        ],
      );
      const parsed = z.array(candidate).max(maxChildChecks).safeParse(rows.rows);
      if (!parsed.success) return err({ code: "INVALID_BINDING" });
      return ok(new Map(parsed.data.map((row) => [row.vault.toLowerCase(), row])));
    });
  }

  function complete(task: Review, result: ChildAnswers | Proof<NestedSimulation>) {
    return database(async () => {
      const saved = await pool.query(
        `INSERT INTO chain_ops.review_result
           (scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,
            block_number,block_hash,policy_version,action_digest,sender,result,expires_at)
         SELECT scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,
            block_number,block_hash,policy_version,action_digest,sender,$13,
            least(q.deadline,statement_timestamp()+interval '10 seconds')
         FROM chain_ops.pending_review q
         WHERE ${bound} AND q.request_id=$8 AND q.action_digest=$9 AND q.block_number=$10 AND q.block_hash=$11
           AND q.payload=$12::jsonb
         ON CONFLICT DO NOTHING RETURNING pg_notify('review_result','')`,
        [
          ...identity,
          task.request_id,
          task.action_digest,
          task.block_number,
          task.block_hash,
          JSON.stringify(task.payload),
          JSON.stringify(result),
        ],
      );
      return ok(saved.rowCount === 1);
    });
  }
  return { pending, children, complete };
}
export type ReviewStore = ReturnType<typeof reviewStore>;
