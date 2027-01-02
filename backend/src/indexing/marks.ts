import { setImmediate as nextTurn } from "node:timers/promises";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { BlockRef } from "../../../packages/fusion-read/src/types.js";
import { markSchema, type Mark, type TimedMark, type TimedSample } from "../assets/basketPerformance.js";
import { transaction, type Store } from "./database.js";
import { address, hash, uint, type Outcome, type Scope } from "./model.js";

const invalid = err({ code: "INVALID_MARK" } as const);
const observation = z.object({
  number: z.int().nonnegative(),
  hash,
  timestamp: z
    .int()
    .nonnegative()
    .refine((t) => Number.isSafeInteger(t * 1000)),
});
const sample = markSchema.extend({ address, factory: address });

// The verified chain reader may run ahead of Ponder. Save the observation
// independently and check its canonical launch and checkpoint only on read.
export function saveMarks(
  store: Store & { runtimeGeneration: string },
  block: BlockRef,
  marks: readonly Mark[],
): Promise<Outcome<void>> {
  return transaction(store, async (db) => {
    const parsed = observation.safeParse(block);
    if (!parsed.success) return invalid;
    const { number, hash, timestamp } = parsed.data;
    const verified = await db.query(
      `SELECT 1 FROM chain_ops.active_head WHERE scope_id=$1 AND runtime_generation=$2
       AND block_number=$3 AND block_hash=$4 AND generation_id=$5 AND block_timestamp=$6
       AND verified_at <= clock_timestamp() AND expires_at > clock_timestamp()`,
      [store.scopeId, store.runtimeGeneration, number, hash, store.generationId, timestamp],
    );
    if (verified.rowCount !== 1) return err({ code: "HEAD_UNAVAILABLE" });
    return mergeMarks(db, store, block, marks);
  });
}

// Both the verified-head writer and delayed canonical sample processing
// share the same exact, non-degrading conflict rule.
export async function mergeMarks(
  db: PoolClient,
  store: Scope,
  block: BlockRef,
  marks: readonly Mark[],
): Promise<Outcome<void>> {
  const observed = observation.safeParse(block);
  const parsed = z.array(sample).safeParse(marks);
  if (!observed.success || !parsed.success) return invalid;
  const { number, hash, timestamp } = observed.data;
  const entries = parsed.data;
  if (
    new Set(entries.map((row) => row.address)).size !== entries.length ||
    entries.some(({ basket }) => basket.block.hash !== hash || basket.block.number !== String(number))
  )
    return invalid;
  const saved = await db.query(
    `INSERT INTO fusion_app.valuation_mark AS m
         (scope_id,vault,factory,block_number,block_hash,block_timestamp,method,basket,complete,numerator,denominator)
       SELECT $1,vault,factory,$2,$3,$4,method,basket,n IS NOT NULL,n,d
       FROM jsonb_to_recordset($5::jsonb) AS observations(vault text,factory text,method text,basket jsonb,n numeric,d numeric)
       ON CONFLICT (scope_id,vault,block_hash,method) DO UPDATE SET
         basket=CASE WHEN excluded.complete THEN excluded.basket ELSE m.basket END,
         complete=m.complete OR excluded.complete,
         numerator=coalesce(excluded.numerator,m.numerator),denominator=coalesce(excluded.denominator,m.denominator)
       WHERE m.block_number=excluded.block_number AND m.block_timestamp=excluded.block_timestamp
         AND m.factory=excluded.factory AND (NOT m.complete OR NOT excluded.complete OR
           (m.numerator=excluded.numerator AND m.denominator=excluded.denominator AND (m.basket-'parents')=(excluded.basket-'parents')))`,
    [
      store.scopeId,
      number,
      hash,
      timestamp,
      JSON.stringify(
        entries.map(({ address: vault, factory, method, basket, backing }) => ({
          vault,
          factory,
          method,
          basket,
          ...(backing.kind === "some" ? backing.value : {}),
        })),
      ),
    ],
  );
  return saved.rowCount === entries.length ? ok(undefined) : invalid;
}

const stored = z.object({
  vault: address,
  factory: address,
  block_number: uint,
  block_hash: hash,
  block_timestamp: uint.transform(Number).refine((value) => Number.isSafeInteger(value * 1000)),
  method: sample.shape.method,
  basket: sample.shape.basket,
  complete: z.boolean(),
  numerator: z.string().nullable(),
  denominator: z.string().nullable(),
});

// A mark counts only at a canonical launch and checkpoint of the selected generation.
const canonicalMarks = `FROM fusion_app.valuation_mark m
     JOIN chain_v1.portfolio p ON p.scope_id=m.scope_id AND p.vault=m.vault AND p.factory=m.factory
       AND p.generation_id=$2 AND p.stream_id='local' AND p.launch_block<=m.block_number
     JOIN chain_v1.checkpoint c ON c.scope_id=p.scope_id AND c.generation_id=p.generation_id AND c.stream_id=p.stream_id
       AND c.through_block=m.block_number AND c.through_hash=m.block_hash AND c.through_timestamp=m.block_timestamp
     WHERE m.scope_id=$1 AND m.block_number <= $3 AND m.vault=ANY($4::text[])
     ORDER BY m.block_number,m.vault`;

const fraction = markSchema.shape.backing;
const storedSample = stored.omit({ basket: true }).extend({ supply: markSchema.shape.basket.shape.supply });
const SAMPLE_BATCH = 500;

/**
 * Every mark that `readMarks` selects, reduced to what charts and returns use.
 * The holdings, exposure and parents of each basket stay in the database: every
 * writer validates them, and history never reads them. A table constraint keeps
 * the basket's own block equal to the columns read here.
 */
export async function readSamples(
  db: PoolClient,
  scope: Scope,
  block: bigint,
  vaults: readonly string[],
): Promise<Outcome<TimedSample[]>> {
  if (!vaults.length) return ok([]);
  const result = await db.query(
    `SELECT m.vault,m.factory,m.block_number,m.block_hash,m.block_timestamp,m.method,m.complete,
       m.numerator,m.denominator,m.basket->'supply' AS supply ${canonicalMarks}`,
    [scope.scopeId, scope.generationId, block, vaults],
  );
  const samples: TimedSample[] = [];
  for (const [index, input] of result.rows.entries()) {
    // History grows with every observed block. Do not hold up other requests.
    if (index && index % SAMPLE_BATCH === 0) await nextTurn();
    const row = storedSample.safeParse(input);
    if (!row.success) return invalid;
    const { vault, factory, complete, supply, numerator: n, denominator: d } = row.data;
    const backing = fraction.safeParse(complete ? some({ n, d }) : none());
    if (!backing.success || complete !== (n !== null) || complete !== (d !== null)) return invalid;
    samples.push({
      mark: {
        address: vault,
        factory,
        basket: { block: { number: String(row.data.block_number), hash: row.data.block_hash }, supply },
        backing: backing.data,
      },
      atMs: row.data.block_timestamp * 1000,
    });
  }
  return ok(samples);
}

/** Complete marks with their baskets. Use `readSamples` to serve charts and returns. */
export async function readMarks(
  db: PoolClient,
  scope: Scope,
  block: bigint,
  vaults: readonly string[],
): Promise<Outcome<TimedMark[]>> {
  if (!vaults.length) return ok([]);
  const result = await db.query(`SELECT m.* ${canonicalMarks}`, [scope.scopeId, scope.generationId, block, vaults]);
  const rows = z.array(stored).safeParse(result.rows);
  if (!rows.success) return invalid;
  const marks: TimedMark[] = [];
  for (const row of rows.data) {
    const { block_number, block_hash, basket, method, numerator: n, denominator: d } = row;
    if (
      String(block_number) !== basket.block.number ||
      block_hash !== basket.block.hash ||
      row.complete !== (n !== null) ||
      row.complete !== (d !== null)
    )
      return invalid;
    const parsed = sample.safeParse({
      address: row.vault,
      factory: row.factory,
      basket,
      method,
      backing: row.complete ? some({ n, d }) : none(),
    });
    if (!parsed.success) return invalid;
    marks.push({ mark: parsed.data, atMs: row.block_timestamp * 1000 });
  }
  return ok(marks);
}
