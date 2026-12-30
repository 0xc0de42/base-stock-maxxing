import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Registration } from "../assets/registry.js";
import { accountingVersion } from "./contributions.js";
import { transaction, type Store } from "./database.js";
import { address, hash, uint, type Anchor, type Outcome, type Scope } from "./model.js";

interface RegisteredVault {
  factory: string;
  creator: string;
  vault: string;
  token: string;
}
export interface Deposit extends RegisteredVault {
  seedEventId: string;
  initialShares: bigint;
  initialSpend: bigint;
  isolated: boolean;
  name: Option<string>;
  symbol: Option<string>;
}
export interface Native extends RegisteredVault {
  poolId: string;
  outstandingSupply: bigint;
  creatorShares: bigint;
  venue: string;
}
export interface Registry {
  deposits: Registration<Deposit>[];
  native: Registration<Native>[];
}
export interface Snapshot {
  timestamp: number;
  registry: Registry;
}

const gap = err({ code: "COVERAGE_GAP" } as const);
const height = uint.transform(Number).pipe(z.int().nonnegative());
const seconds = height.refine((value) => Number.isSafeInteger(value * 1000));
const coverage = z.object({ through_timestamp: seconds, deposit_total: height, native_total: height });
const position = z.object({
  event_id: hash,
  block_number: height,
  block_timestamp: seconds,
  transaction_index: z.int().nonnegative(),
  log_index: z.int().nonnegative(),
  factory: address,
  vault: address,
  token: address,
  creator: address,
});
type Position = z.output<typeof position>;
const label = z
  .string()
  .trim()
  .nullable()
  .transform((text): Option<string> => (text ? some(text) : none()));
const deposit = position.extend({
  seed_event_id: hash,
  initial_shares: uint.refine((value) => value > 0n),
  initial_spend: uint.refine((value) => value > 0n),
  isolated: z.boolean(),
  name: label,
  symbol: label,
});
const native = position.extend({ pool_id: hash, outstanding_supply: uint, creator_shares: uint, venue: hash });

function registration<T>(row: Position, value: T): Registration<T> {
  return {
    id: row.event_id,
    blockNumber: row.block_number,
    transactionIndex: row.transaction_index,
    logIndex: row.log_index,
    createdAtMs: some(row.block_timestamp * 1000),
    value,
  };
}

export const depositQuery = `SELECT l.event_id,l.block_number,l.block_timestamp,l.transaction_index,l.log_index,
            p.factory,p.vault,p.creator,p.token,p.seed_event_id,p.initial_shares,p.initial_spend,p.isolated,p.name,p.symbol
     FROM chain_v1.portfolio p
     JOIN chain_v1.source f USING (scope_id,generation_id,stream_id,source_id)
     JOIN LATERAL (
       SELECT event_id,block_number,block_hash,block_timestamp,transaction_hash,transaction_index,log_index
       FROM chain_v1.event_log
       WHERE scope_id=p.scope_id AND generation_id=p.generation_id AND stream_id=p.stream_id
         AND event_id=p.creation_event_id AND source_id=p.source_id AND emitter=p.factory
         AND block_number=p.launch_block AND kind='PortfolioCreated' LIMIT 1
     ) l ON true
     JOIN LATERAL (
       SELECT 1 FROM chain_v1.event_log
       WHERE scope_id=p.scope_id AND generation_id=p.generation_id AND stream_id=p.stream_id
         AND event_id=p.seed_event_id AND source_id=p.source_id AND kind='Deposited' AND emitter=p.vault
         AND block_number=l.block_number AND block_hash=l.block_hash AND block_timestamp=l.block_timestamp
         AND transaction_hash=l.transaction_hash AND transaction_index=l.transaction_index AND log_index<l.log_index
       LIMIT 1
     ) seed ON true
     JOIN LATERAL (
       SELECT 1 FROM chain_v1.settlement
       WHERE scope_id=p.scope_id AND generation_id=p.generation_id AND stream_id=p.stream_id
         AND event_id=p.seed_event_id AND kind='Deposited' AND vault=p.vault
         AND actor=p.creator AND shares=p.initial_shares AND quote=p.initial_spend LIMIT 1
     ) settlement ON true
     JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
     WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
       AND p.vault=p.token AND p.factory=p.source_id AND p.factory=f.emitter AND p.launch_block <= $3
       AND f.family IN ('clanker-vault','deposit') AND p.launch_block >= f.start_block
       AND c.through_block=p.launch_block AND c.through_timestamp=l.block_timestamp AND c.through_hash=l.block_hash
     ORDER BY l.block_number DESC,l.transaction_index DESC,l.log_index DESC`;

export const nativeQuery = `SELECT l.event_id,l.block_number,l.block_timestamp,l.transaction_index,l.log_index,
            n.factory,n.vault,n.creator,n.token,n.pool_id,n.outstanding_supply,n.creator_shares,n.venue
     FROM chain_v1.native_registration n
     JOIN LATERAL (
       SELECT event_id,block_number,block_hash,block_timestamp,transaction_index,log_index
       FROM chain_v1.event_log
       WHERE scope_id=n.scope_id AND generation_id=n.generation_id AND stream_id=n.stream_id
         AND event_id=n.event_id AND source_id=n.factory AND emitter=n.factory AND kind='PortfolioLaunched'
       LIMIT 1
     ) l ON true
     JOIN chain_v1.source f USING (scope_id,generation_id,stream_id)
     JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
     WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND l.block_number <= $3
       AND n.factory=f.source_id AND f.emitter=n.factory AND f.family='native'
       AND l.block_number >= f.start_block
       AND l.block_number=c.through_block AND l.block_hash=c.through_hash AND l.block_timestamp=c.through_timestamp
     ORDER BY l.block_number DESC,l.transaction_index DESC,l.log_index DESC`;

// A historical checkpoint is independently useful while a more recent
// block is being drained. Never advertise a partially drained target.
export async function snapshot(db: PoolClient, scope: Scope, target: Anchor): Promise<Outcome<Snapshot>> {
  if (!hash.safeParse(target.hash).success || target.block < 0n || target.block > BigInt(Number.MAX_SAFE_INTEGER)) {
    return err({ code: "INVALID_HEAD" });
  }
  const key = [scope.scopeId, scope.generationId, target.block];
  const proof = await db.query(
    `SELECT a.through_timestamp,a.deposit_total,a.native_total
     FROM fusion_app.consumer_anchor a
     JOIN fusion_app.consumer_cursor d USING (scope_id,generation_id,stream_id,consumer)
     JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
     JOIN chain_v1.stream_head h USING (scope_id,generation_id,stream_id)
     WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND consumer='fusion'
       AND a.through_block=$3 AND a.through_hash=$4 AND a.accounting_version=$5
       AND d.through_block >= $3 AND (d.through_block > $3 OR d.through_hash=$4)
       AND c.through_block=$3 AND c.through_hash=$4 AND c.through_timestamp=a.through_timestamp
       AND h.from_block <= $3 AND (h.through_block > $3 OR (h.through_block=$3 AND h.through_hash=$4))
       AND ARRAY(SELECT source_id FROM chain_v1.source
         WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
           AND start_block <= $3 AND (end_block IS NULL OR end_block >= $3) ORDER BY source_id)
         = ARRAY(SELECT jsonb_object_keys(c.source_counts) ORDER BY 1)`,
    [...key, target.hash, accountingVersion],
  );
  const covered = coverage.safeParse(proof.rows[0]);
  if (proof.rowCount !== 1 || !covered.success) return gap;

  // Creation and seed links remain necessary even on inactive markets.
  // Start with registrations, then use the full event primary keys to
  // avoid scanning unrelated historical transactions.
  const launches = await db.query(depositQuery, key);
  const deposits = z.array(deposit).safeParse(launches.rows);
  if (
    !deposits.success ||
    deposits.data.length !== covered.data.deposit_total ||
    new Set(deposits.data.map((row) => row.vault)).size !== deposits.data.length
  )
    return gap;

  const separate = await db.query(nativeQuery, key);
  const registrations = z.array(native).safeParse(separate.rows);
  if (!registrations.success || registrations.data.length !== covered.data.native_total) return gap;
  const registry: Registry = {
    deposits: deposits.data.map((row) =>
      registration(row, {
        factory: row.factory,
        creator: row.creator,
        vault: row.vault,
        token: row.token,
        seedEventId: row.seed_event_id,
        initialShares: row.initial_shares,
        initialSpend: row.initial_spend,
        isolated: row.isolated,
        name: row.name,
        symbol: row.symbol,
      }),
    ),
    native: registrations.data.map((row) =>
      registration(row, {
        factory: row.factory,
        creator: row.creator,
        vault: row.vault,
        token: row.token,
        poolId: row.pool_id,
        outstandingSupply: row.outstanding_supply,
        creatorShares: row.creator_shares,
        venue: row.venue,
      }),
    ),
  };
  return ok({ timestamp: covered.data.through_timestamp, registry });
}

export function readRegistry(store: Store, target: Anchor): Promise<Outcome<Registry>> {
  return transaction(store, async (db) => {
    const result = await snapshot(db, store, target);
    return result.kind === "error" ? result : ok(result.value.registry);
  });
}
