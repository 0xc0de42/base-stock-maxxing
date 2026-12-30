import { err, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Ledger } from "../assets/basketTrades.js";
import { accountingVersion } from "./contributions.js";
import { address, uint, type Outcome, type Scope } from "./model.js";
import type { Snapshot } from "./registry.js";

// A sum of uint256 quotes need not fit in uint256.
const total = z
  .string()
  .regex(/^(?:0|[1-9]\d*)$/)
  .transform(BigInt);
const volume = z.object({
  factory: address,
  vault: address,
  entries: uint,
  direct: total,
  nested: total,
  internal: total,
});

// Restrict the range before joining canonical identities. A contribution is
// usable only while its source log and matching settlement remain canonical.
// Bound each primary-key lookup to one row. Otherwise PostgreSQL can hash
// join all historical logs and settlements before filtering by time.
export const volumeQuery = `
  SELECT t.factory,t.vault,count(*) AS entries,
         coalesce(sum(t.quote) FILTER (WHERE t.category='direct'),0) AS direct,
         coalesce(sum(t.quote) FILTER (WHERE t.category='nested'),0) AS nested,
         coalesce(sum(t.quote) FILTER (WHERE t.category='internal'),0) AS internal
  FROM fusion_app.trade_contribution t
  JOIN LATERAL (
    SELECT l.kind FROM chain_v1.event_log l
    WHERE l.scope_id=t.scope_id AND l.generation_id=t.generation_id AND l.stream_id=t.stream_id
      AND l.event_id=t.event_id AND l.block_number=t.block_number AND l.block_hash=t.block_hash
      AND l.block_timestamp=t.block_timestamp AND l.source_id=t.factory AND l.emitter=t.vault
    LIMIT 1
  ) event ON true
  JOIN LATERAL (
    SELECT 1 FROM chain_v1.settlement s
    WHERE s.scope_id=t.scope_id AND s.generation_id=t.generation_id AND s.stream_id=t.stream_id
      AND s.event_id=t.event_id AND s.vault=t.vault AND s.quote=t.quote AND s.kind=event.kind
    LIMIT 1
  ) settlement ON true
  JOIN LATERAL (
    SELECT 1 FROM chain_v1.checkpoint c
    WHERE c.scope_id=t.scope_id AND c.generation_id=t.generation_id AND c.stream_id=t.stream_id
      AND c.through_block=t.block_number AND c.through_hash=t.block_hash AND c.through_timestamp=t.block_timestamp
    LIMIT 1
  ) checkpoint ON true
  WHERE t.scope_id=$1 AND t.generation_id=$2 AND t.stream_id='local' AND t.accounting_version=$3
    AND t.block_number <= $4 AND t.block_timestamp > $5 AND t.block_timestamp <= $6
  GROUP BY t.factory,t.vault`;

export async function readVolume(
  db: PoolClient,
  scope: Scope,
  block: bigint,
  { registry, timestamp }: Snapshot,
): Promise<Outcome<Ledger>> {
  const key = [scope.scopeId, scope.generationId, accountingVersion, block, timestamp - 86_400, timestamp];
  // Future heights are irrelevant to a historical read. A later settlement
  // time at or below this height is a clock regression, even on an idle head.
  const expected = await db.query(
    `SELECT coalesce(sum(trade_count),0) AS entries,coalesce(bool_or(through_timestamp > $6),false) AS regression
     FROM fusion_app.consumer_anchor
     WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND consumer='fusion'
       AND accounting_version=$3 AND through_block <= $4 AND through_timestamp > $5 AND trade_count > 0`,
    key,
  );
  const counts = z.object({ entries: uint, regression: z.boolean() }).safeParse(expected.rows[0]);
  if (!counts.success) return err({ code: "COVERAGE_GAP" });
  if (counts.data.regression) return err({ code: "CLOCK_REGRESSION" });
  const result = await db.query(volumeQuery, key);
  const rows = z.array(volume).safeParse(result.rows);
  if (!rows.success || rows.data.reduce((n, v) => n + v.entries, 0n) !== counts.data.entries)
    return err({ code: "COVERAGE_GAP" });

  const ledger: Ledger = { platform: 0n, baskets: new Map(), launches: launchHistory(registry) };
  for (const vault of ledger.launches.keys()) ledger.baskets.set(vault, { direct: 0n, nested: 0n, internal: 0n });
  for (const { vault, factory, direct, nested, internal } of rows.data) {
    if (ledger.launches.get(vault)?.factory !== factory) return err({ code: "COVERAGE_GAP" });
    ledger.baskets.set(vault, { direct, nested, internal });
    ledger.platform += direct;
  }
  return ok(ledger);
}

export function launchHistory(registry: Snapshot["registry"]): Ledger["launches"] {
  const launches: Ledger["launches"] = new Map();
  for (const { value, blockNumber } of registry.deposits) {
    launches.set(value.vault, {
      factory: value.factory,
      block: blockNumber,
      isolated: value.isolated,
      supply: value.initialShares,
    });
  }
  return launches;
}
