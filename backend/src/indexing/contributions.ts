import { isDeepStrictEqual } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { classifyTransaction, matchesSeed, type Settlement, type Volume } from "../assets/tradeAccounting.js";
import { address, hash, uint, type Checkpoint, type Cursor, type Outcome, type Page } from "./model.js";

export const accountingVersion = 1;
const invalid = err({ code: "INVALID_TRADE_HISTORY" } as const);
const gap = err({ code: "COVERAGE_GAP" } as const);
const count = z.int().nonnegative();
const sourceTotals = z.object({
  source_id: address,
  log_count: count,
  deposits: count,
  native: count,
  trades: count,
});
interface Counts {
  deposits: number;
  native: number;
  trades: number;
}

// Compare every active interval, including an empty factory. A matching grand
// total can still hide a missing source or an event assigned to the wrong one.
async function checkSources(db: PoolClient, target: Checkpoint): Promise<Outcome<Counts>> {
  const proof = await db.query(
    `SELECT f.source_id, count(l.event_id)::int AS log_count,
       count(*) FILTER (WHERE l.kind='PortfolioCreated')::int AS deposits,
       count(*) FILTER (WHERE l.kind='PortfolioLaunched')::int AS native,
       count(*) FILTER (WHERE l.kind IN ('Deposited','Redeemed','CashReinvested'))::int AS trades
     FROM chain_v1.source f
     LEFT JOIN chain_v1.event_log l ON l.scope_id=f.scope_id AND l.generation_id=f.generation_id
       AND l.stream_id=f.stream_id AND l.source_id=f.source_id AND l.block_number=$3
     WHERE f.scope_id=$1 AND f.generation_id=$2 AND f.stream_id='local' AND f.emitter=f.source_id
       AND f.start_block <= $3 AND (f.end_block IS NULL OR f.end_block >= $3)
       AND (f.start_block <> $3 OR f.anchor_hash=$4)
     GROUP BY f.source_id`,
    [target.scopeId, target.generationId, target.throughBlock, target.throughHash],
  );
  const sources = z.array(sourceTotals).nonempty().safeParse(proof.rows);
  if (!sources.success || sources.data.length !== Object.keys(target.sourceCounts).length) return gap;
  const totals = { deposits: 0, native: 0, trades: 0 };
  let count = 0;
  for (const row of sources.data) {
    if (row.log_count !== target.sourceCounts[row.source_id]) return gap;
    count += row.log_count;
    totals.deposits += row.deposits;
    totals.native += row.native;
    totals.trades += row.trades;
  }
  return count === target.logCount ? ok(totals) : gap;
}

const evidence = z.object({
  event_id: hash,
  emitter: address,
  source_id: address,
  block_hash: hash,
  block_timestamp: uint,
  transaction_hash: hash,
  kind: z.string(),
  transaction_index: count,
  log_index: count,
  topics: z.array(hash),
  data: z.string(),
  creation: z
    .object({
      vault: address,
      holder: address,
      shares: uint,
      spent: uint,
      seed: hash,
      isolated: z.boolean(),
      first: count,
      fills: count,
    })
    .nullable(),
  settlement: z
    .object({
      holder: address,
      shares: uint,
      amount: uint,
      owner: address.nullable(),
      amounts: z.array(uint).min(1).max(10),
    })
    .nullable(),
  native_id: hash.nullable(),
  registration_id: hash.nullable(),
  market_registration_id: hash.nullable(),
});

interface Trade extends Settlement {
  eventId: string;
  factory: string;
  logIndex: number;
}

interface Contribution {
  trade: Trade;
  category: keyof Volume;
}

function classify(page: Page, rows: z.output<typeof evidence>[]): Outcome<Contribution[]> {
  const contributions: Contribution[] = [];
  const launches = new Map<string, { factory: string }>();
  const trades = new Map<string, Trade>();
  for (const [i, log] of page.logs.entries()) {
    const row = rows[i];
    if (
      row.event_id !== log.eventId ||
      row.emitter !== log.emitter ||
      row.source_id !== log.sourceId ||
      row.block_hash !== page.target.throughHash ||
      row.block_timestamp !== page.target.throughTimestamp ||
      row.kind !== log.kind ||
      row.transaction_hash !== log.transactionHash ||
      row.transaction_index !== log.transactionIndex ||
      row.log_index !== log.logIndex ||
      !isDeepStrictEqual(row.topics, log.topics) ||
      row.data !== log.data
    )
      return gap;
    switch (log.kind) {
      case "Deposited":
      case "Redeemed":
      case "CashReinvested": {
        const s = row.settlement;
        if (!s) return invalid;
        launches.set(log.emitter, { factory: log.sourceId });
        if (s.owner) launches.set(s.holder, { factory: s.owner });
        trades.set(log.eventId, {
          eventId: log.eventId,
          factory: log.sourceId,
          emitter: log.emitter,
          action: log.kind,
          holder: s.holder,
          amount: s.amount,
          shares: s.shares,
          logIndex: log.logIndex,
        });
        break;
      }
      case "PortfolioCreated": {
        const creation = row.creation;
        if (!creation) return invalid;
        const seed = trades.get(creation.seed);
        if (
          !seed ||
          seed.factory !== log.sourceId ||
          seed.logIndex !== creation.first ||
          seed.logIndex >= log.logIndex ||
          creation.isolated !== (creation.fills === 1) ||
          !matchesSeed(creation, seed)
        )
          return invalid;
        break;
      }
      case "PortfolioLaunched":
        if (row.native_id !== log.eventId) return gap;
        break;
      case "RouteRegistered":
        if (row.registration_id !== log.eventId) return gap;
        break;
      case "ClankerMarketRegistered":
        if (!row.market_registration_id || row.market_registration_id !== page.logs[i + 1]?.eventId) return gap;
        break;
      case "Transfer":
      case "Closed":
      case "FeeCharged":
      case "Credited":
      case "Claimed":
      case "CreatorRecipientUpdated":
        break;
      default:
        return log.kind satisfies never;
    }
    if (page.logs[i + 1]?.transactionIndex !== log.transactionIndex) {
      const classified = classifyTransaction([...trades.values()], launches);
      if (classified.kind === "error") return classified;
      contributions.push(...classified.value);
      trades.clear();
      launches.clear();
    }
  }
  return ok(contributions);
}

// Check the exact SQL prefix and the next transaction boundary. The seed
// and its creation must be in this transaction, but isolation depends on
// every fill in the completed block, even one on a later HTTP page.
export async function accountPage(db: PoolClient, cursor: Cursor, page: Page): Promise<Outcome<Counts>> {
  const { target: c, logs, partial } = page;
  const totals = await checkSources(db, c);
  if (totals.kind === "error") return totals;
  const after = cursor.partial.kind === "some" ? cursor.partial.value : null;
  const consumed = (after?.consumed ?? 0) + logs.length;
  if (partial.kind === "some") {
    const position = partial.value;
    const last = logs.at(-1);
    if (
      !last ||
      consumed >= c.logCount ||
      position.block !== c.throughBlock ||
      position.hash !== c.throughHash ||
      position.consumed !== consumed ||
      position.transactionIndex !== last.transactionIndex ||
      position.logIndex !== last.logIndex
    )
      return gap;
  } else if (consumed !== c.logCount) return gap;
  const key = [c.scopeId, c.generationId, c.throughBlock];
  const proof = await db.query(
    `WITH batch AS MATERIALIZED (
       SELECT * FROM chain_v1.event_log WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
       AND block_number=$3 AND (transaction_index,log_index)>($4,$5)
       ORDER BY transaction_index,log_index LIMIT $6
     )
     SELECT l.*, n.event_id AS native_id, r.event_id AS registration_id, m.registration_event_id AS market_registration_id,
       CASE WHEN p.vault IS NOT NULL THEN jsonb_build_object(
         'vault',p.vault,'holder',p.creator,'shares',p.initial_shares::text,'spent',p.initial_spend::text,
         'seed',p.seed_event_id,'isolated',p.isolated,'first',activity.first,'fills',activity.fills) END AS creation,
       CASE WHEN v.vault IS NOT NULL THEN jsonb_build_object(
         'holder',s.actor,'shares',s.shares::text,'amount',s.quote::text,'amounts',s.amounts::text[],
         'owner',owner.factory) END AS settlement
     FROM batch l
     LEFT JOIN chain_v1.native_registration n ON n.scope_id=l.scope_id AND n.generation_id=l.generation_id
       AND n.stream_id=l.stream_id AND n.event_id=l.event_id AND n.factory=l.source_id AND n.factory=l.emitter
     LEFT JOIN chain_v1.route_registration r ON r.scope_id=l.scope_id AND r.generation_id=l.generation_id
       AND r.stream_id=l.stream_id AND r.event_id=l.event_id AND r.executor=l.source_id AND r.executor=l.emitter
       AND r.route_policy_version IN (1,2) AND r.route_digest=l.topics[4]
     LEFT JOIN chain_v1.clanker_market m ON m.scope_id=l.scope_id AND m.generation_id=l.generation_id
       AND m.stream_id=l.stream_id AND m.event_id=l.event_id AND m.executor=l.source_id AND m.executor=l.emitter
       AND m.pool_id=l.topics[3]
     LEFT JOIN chain_v1.portfolio p ON p.scope_id=l.scope_id AND p.generation_id=l.generation_id AND p.stream_id=l.stream_id
       AND p.creation_event_id=l.event_id AND p.factory=l.emitter AND p.factory=l.source_id AND p.source_id=p.factory
       AND p.vault=p.token AND p.launch_block=l.block_number
     LEFT JOIN LATERAL (
       SELECT min(log_index) AS first, count(*) AS fills FROM chain_v1.event_log
       WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND block_number=$3
         AND emitter=p.vault AND kind IN ('Deposited','Redeemed','CashReinvested')
     ) activity ON p.vault IS NOT NULL
     LEFT JOIN chain_v1.settlement s ON s.scope_id=l.scope_id AND s.generation_id=l.generation_id AND s.stream_id=l.stream_id
       AND s.event_id=l.event_id AND s.vault=l.emitter AND s.kind=l.kind
     LEFT JOIN chain_v1.portfolio v ON v.scope_id=s.scope_id AND v.generation_id=s.generation_id AND v.stream_id=s.stream_id
       AND v.vault=s.vault AND v.vault=v.token AND v.factory=l.source_id AND v.source_id=v.factory AND v.launch_block <= $3
     LEFT JOIN chain_v1.portfolio owner ON owner.scope_id=s.scope_id AND owner.generation_id=s.generation_id
       AND owner.stream_id=s.stream_id AND owner.vault=s.actor AND owner.launch_block <= $3
     ORDER BY l.transaction_index,l.log_index`,
    [...key, after?.transactionIndex ?? -1, after?.logIndex ?? -1, logs.length + 1],
  );
  const rows = z.array(evidence).safeParse(proof.rows);
  if (!rows.success || rows.data.length !== logs.length + (partial.kind === "some" ? 1 : 0)) return gap;
  if (partial.kind === "some" && rows.data[logs.length].transaction_index === partial.value.transactionIndex) {
    return err({ code: "INVALID_PAGE" });
  }
  const classified = classify(page, rows.data);
  if (classified.kind === "error") return classified;
  const entries = classified.value;
  if (entries.length) {
    await db.query(
      `INSERT INTO fusion_app.trade_contribution
        (scope_id,generation_id,stream_id,accounting_version,event_id,block_number,block_hash,block_timestamp,
          factory,vault,category,quote)
       SELECT $1,$2,'local',$4,event_id,$3,$5,$6,factory,vault,category,quote
         FROM unnest($7::text[],$8::text[],$9::text[],$10::text[],$11::numeric[])
         AS entries(event_id,factory,vault,category,quote)`,
      [
        ...key,
        accountingVersion,
        c.throughHash,
        c.throughTimestamp,
        entries.map((e) => e.trade.eventId),
        entries.map((e) => e.trade.factory),
        entries.map((e) => e.trade.emitter),
        entries.map((e) => e.category),
        entries.map((e) => e.trade.amount),
      ],
    );
  }
  return totals;
}

export async function saveAccountingAnchor(db: PoolClient, c: Checkpoint, counts: Counts): Promise<Outcome<void>> {
  const result = await db.query(
    `INSERT INTO fusion_app.consumer_anchor
     (scope_id,generation_id,stream_id,consumer,through_block,through_hash,through_timestamp,
      accounting_version,trade_count,deposit_total,native_total)
     SELECT $1::text,$2::text,'local','fusion',$3::numeric,$4::text,$5::numeric,$6::int,$7::int,prior.deposits+$8,prior.native+$9
     FROM (
       SELECT 0::bigint AS deposits,0::bigint AS native WHERE $10::text IS NULL
       UNION ALL
       SELECT deposit_total,native_total FROM fusion_app.consumer_anchor
       WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND consumer='fusion'
         AND through_block=$3::numeric-1 AND through_hash=$10 AND accounting_version=$6
     ) prior
     WHERE $7::integer = (SELECT count(*) FROM fusion_app.trade_contribution
       WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local' AND accounting_version=$6
         AND block_number=$3 AND block_hash=$4 AND block_timestamp=$5)`,
    [
      c.scopeId,
      c.generationId,
      c.throughBlock,
      c.throughHash,
      c.throughTimestamp,
      accountingVersion,
      counts.trades,
      counts.deposits,
      counts.native,
      c.previousHash,
    ],
  );
  return result.rowCount === 1 ? ok(undefined) : gap;
}
