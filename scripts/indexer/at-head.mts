import { and, eq } from "@ponder/client";
import type { Hash } from "viem";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { scopeId } from "./anvil.mjs";
import type { Ponder } from "./local.mjs";

type Relation = Exclude<(typeof schema)[keyof typeof schema], typeof schema.streamHead>;

// Ponder 0.18 drops live-query triggers during rollback. If the replacement
// never writes a reverted table, a query on that table alone can stay cached.
// Require one specific canonical head in each SQL statement and its cache key.
export function atHead(indexer: Ponder, target: { number: bigint; hash: Hash }) {
  const h = schema.streamHead;
  const matches = and(
    eq(h.scopeId, scopeId),
    eq(h.generationId, indexer.generationId),
    eq(h.streamId, "local"),
    eq(h.throughBlock, target.number),
    eq(h.throughHash, target.hash),
  );
  return <T extends Relation>(table: T) =>
    indexer.client.db
      .select({ row: table })
      .from<Relation>(table)
      .where(matches)
      .innerJoin(
        h,
        and(eq(h.scopeId, table.scopeId), eq(h.generationId, table.generationId), eq(h.streamId, table.streamId)),
      )
      .then((rows) => rows.map(({ row }) => row));
}
