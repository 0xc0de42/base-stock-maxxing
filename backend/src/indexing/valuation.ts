import { err, ok } from "@fusion/catalog-contracts";
import { z } from "zod";
import { sampleMarks } from "../assets/basketPerformance.js";
import { projectDeposits } from "./baskets.js";
import { transaction } from "./database.js";
import type { IndexedContext } from "./features.js";
import { readHoldings } from "./holdings.js";
import { mergeMarks } from "./marks.js";
import { hash, uint, type Outcome } from "./model.js";
import { snapshot } from "./registry.js";

const height = uint.transform(Number).pipe(z.int().positive());
const pending = z.object({ number: height, hash, timestamp: height, evidence: uint });

// Drain one independently observed block at a time. A newer reader page
// increases evidence, so committing the old count cannot swallow a retry.
export function valueSample(ctx: IndexedContext): Promise<Outcome<boolean>> {
  const { store } = ctx;
  return transaction(store, async (db) => {
    const scope = [store.scopeId, store.generationId, ctx.runtime.generation, ctx.manifestHash];
    const result = await db.query(
      `
      SELECT block_number AS number,block_hash AS hash,block_timestamp AS timestamp,evidence
      FROM chain_ops.pending_valuation WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3
        AND manifest_hash=$4 AND block_number<=$5 ORDER BY block_number LIMIT 1`,
      [...scope, ctx.blockNumber],
    );
    if (result.rowCount === 0) return ok(false);
    const parsed = pending.safeParse(result.rows[0]);
    if (!parsed.success) return err({ code: "INVALID_MARK" });
    const { evidence, ...block } = parsed.data;
    const selected = await snapshot(db, store, { block: BigInt(block.number), hash: block.hash });
    if (selected.kind === "error") return selected;
    if (selected.value.timestamp !== block.timestamp) return err({ code: "INVALID_MARK" });
    const { registry } = selected.value;
    const holdings = await readHoldings(db, ctx, block, registry, "sample");
    if (holdings.kind === "error") return holdings;
    const collection = projectDeposits(ctx, block, registry, holdings.value);
    const marks = sampleMarks(collection).filter(({ address }) => holdings.value.get(address)?.observed);
    const saved = await mergeMarks(db, store, block, marks);
    if (saved.kind === "error") return saved;
    await db.query(
      `
      INSERT INTO fusion_app.valuation_progress AS p
        (scope_id,generation_id,runtime_generation,manifest_hash,block_hash,evidence)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (scope_id,generation_id,runtime_generation,manifest_hash,block_hash)
      DO UPDATE SET evidence=greatest(p.evidence,excluded.evidence)`,
      [...scope, block.hash, evidence],
    );
    return ok(true);
  });
}
