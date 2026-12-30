import { isDeepStrictEqual } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import { escapeIdentifier, type PoolClient } from "pg";
import { z } from "zod";
import { accountTrades, type TradeLog } from "../../../backend/src/assets/basketTrades.js";
import type { Mark } from "../../../backend/src/assets/basketPerformance.js";
import { address, hash, uint } from "../../../backend/src/indexing/model.js";
import { eventId, log } from "../../../packages/indexer/src/creation.js";
import { decodeLocalLog } from "../../../packages/indexer/src/events.js";
import { transition, type State, type VaultEvent } from "../../../packages/indexer/src/vault-accounting.js";
import { type Checked, type Handoff, type Header } from "./model.mjs";

const height = uint.transform(Number).pipe(z.int().nonnegative());
const source = z.object({
  source_id: address,
  family: z.enum(["clanker-vault", "deposit", "native", "local-executor"]),
  version: z.int(),
  start_block: height,
  end_block: height.nullable(),
  anchor_hash: hash,
  fork_instance: hash.nullable(),
  pin_block: height.nullable(),
  pin_hash: hash.nullable(),
  route_policy_version: z.int().nullable(),
});
const checkpoint = z.object({
  through_block: height,
  through_hash: hash,
  through_timestamp: height.refine((s) => Number.isSafeInteger(s * 1000)),
  previous_hash: hash.nullable(),
  log_count: z.int().nonnegative(),
  source_counts: z.record(address, z.int().nonnegative()),
});
const binding = z.object({
  vault: address,
  factory: address,
  version: z.union([z.literal(5), z.literal(2)]),
  assets: z.array(address).min(1).max(10),
  settlement_token: address,
  launch_block: height,
  creation_event_id: hash,
  seed_event_id: hash,
  creator: address,
  initial_spend: uint,
  initial_shares: uint,
  isolated: z.boolean(),
});
const raw = log.extend({
  id: hash,
  source: address,
  kind: z.string(),
  height,
  block: hash,
  timestamp: height,
  transaction: hash,
});

export interface Vault {
  binding: z.output<typeof binding>;
  state: State;
  amounts: bigint[];
  changes: { height: number; event: VaultEvent }[];
  next: number;
}

export interface Canonical {
  headers: Map<number, Header>;
  trades: TradeLog[];
  vaults: Map<string, Vault>;
}

const local = "scope_id=$1 AND generation_id=$2 AND stream_id='local'";
const mismatch = err({ code: "BINDING_MISMATCH" } as const);
const gap = err({ code: "CHECKPOINT_MISMATCH" } as const);
const conflict = err({ code: "EVENT_MISMATCH" } as const);

export async function canonical(db: PoolClient, config: Handoff): Promise<Checked<Canonical>> {
  const {
    scopeId,
    generationId,
    head,
    scope: [instance, execution, factories, start],
  } = config;
  const key = [scopeId, generationId];
  const schema = escapeIdentifier("ponder_" + generationId);
  const stream = await db.query(
    `SELECT from_block FROM ${schema}.stream_head WHERE ${local} AND through_block=$3 AND through_hash=$4`,
    [...key, head.number, head.hash],
  );
  const origin = z
    .array(z.object({ from_block: height }))
    .length(1)
    .safeParse(stream.rows);
  if (!origin.success) return gap;
  const sources = z.array(source).safeParse(
    (
      await db.query(
        `SELECT s.source_id,s.family,s.version,s.start_block,s.end_block,s.anchor_hash,
        b.fork_instance,b.pin_block,b.pin_hash,b.route_policy_version
     FROM ${schema}.source s
     LEFT JOIN ${schema}.factory_binding b USING (scope_id,generation_id,stream_id,source_id,version)
     WHERE ${local} AND s.emitter=s.source_id AND s.start_block=s.deployment_block
       AND s.origin_chain=31337 AND s.rpc_chain=31337`,
        key,
      )
    ).rows,
  );
  if (!sources.success) return mismatch;
  const deposit = sources.data.filter((s) => s.family === "clanker-vault" || s.family === "deposit");
  const active = deposit.find((s) => s.source_id === factories[0]);
  const first = Math.min(...deposit.map((s) => s.start_block));
  // A legacy V2 manifest may start one block before the factory creation
  // because it names the executor deployment at the start of that sequence.
  const earlyV2 = first === start + 1 && deposit.some((s) => s.family === "deposit" && s.start_block === first);
  if (
    !active ||
    active.family !== "clanker-vault" ||
    (active.route_policy_version !== 1 && active.route_policy_version !== 2) ||
    execution.instanceId !== active.source_id + ":" + active.anchor_hash ||
    deposit.length !== factories.length ||
    (first !== start && !earlyV2) ||
    deposit.some(
      (s) =>
        !factories.includes(s.source_id) ||
        s.version !== (s.family === "deposit" ? 2 : 5) ||
        s.fork_instance !== (config.restoredInstance ?? instance) ||
        String(s.pin_block) !== execution.forkBlock.number ||
        s.pin_hash !== execution.forkBlock.hash,
    )
  )
    return mismatch;

  const ranges = await checkpoints(db, schema, key);
  if (ranges.kind === "error") return ranges;
  const headers = verifyAncestry(ranges.value, origin.data[0].from_block, head, sources.data);
  if (headers.kind === "error") return headers;
  const vaults = await loadVaults(db, schema, key);
  if (vaults.kind === "error") return vaults;
  const events = z.array(raw).safeParse(
    (
      await db.query(
        `SELECT event_id AS id, source_id AS source, kind, block_number AS height, block_hash AS block,
       block_timestamp AS timestamp, transaction_hash AS transaction, log_index AS "logIndex",
       emitter AS address, topics, data, false AS removed
     FROM ${schema}.event_log WHERE ${local} ORDER BY block_number, log_index`,
        key,
      )
    ).rows,
  );
  if (!events.success) return conflict;
  const trades = verifyEvents(config, sources.data, ranges.value, events.data, vaults.value);
  return trades.kind === "error" ? trades : ok({ headers: headers.value, vaults: vaults.value, trades: trades.value });
}

async function checkpoints(
  db: PoolClient,
  schema: string,
  key: string[],
): Promise<Checked<z.output<typeof checkpoint>[]>> {
  const rows = z.array(checkpoint).safeParse(
    (
      await db.query(
        `SELECT through_block,through_hash,through_timestamp,previous_hash,log_count,source_counts
     FROM ${schema}.checkpoint WHERE ${local} AND from_block=through_block ORDER BY through_block`,
        key,
      )
    ).rows,
  );
  return rows.success ? ok(rows.data) : gap;
}

function verifyAncestry(
  checkpoints: z.output<typeof checkpoint>[],
  first: number,
  head: Header,
  sources: z.output<typeof source>[],
): Checked<Map<number, Header>> {
  const headers = new Map<number, Header>();
  let next = first;
  let previous: string | null = null;
  for (const c of checkpoints) {
    if (c.through_block !== next || c.previous_hash !== previous) return gap;
    headers.set(next, { number: next, hash: c.through_hash, timestamp: c.through_timestamp });
    next++;
    previous = c.through_hash;
  }
  if (
    next !== head.number + 1 ||
    !isDeepStrictEqual(headers.get(head.number), head) ||
    sources.some((s) => headers.get(s.start_block)?.hash !== s.anchor_hash)
  )
    return gap;

  return ok(headers);
}

async function loadVaults(db: PoolClient, schema: string, key: string[]): Promise<Checked<Map<string, Vault>>> {
  const bindings = z.array(binding).safeParse(
    (
      await db.query(
        `SELECT p.vault,p.factory,b.version,b.assets,b.settlement_token,p.launch_block,p.initial_shares,p.isolated,
       p.creation_event_id,p.seed_event_id,p.creator,p.initial_spend
     FROM ${schema}.portfolio p
     JOIN ${schema}.vault_binding b USING (scope_id,generation_id,stream_id,source_id,vault,creation_event_id)
     JOIN ${schema}.factory_binding f USING (scope_id,generation_id,stream_id,source_id,version,implementation,settlement_token)
     JOIN ${schema}.checkpoint c USING (scope_id,generation_id,stream_id)
     JOIN ${schema}.checkpoint d USING (scope_id,generation_id,stream_id)
     JOIN ${schema}.event_log e USING (scope_id,generation_id,stream_id,source_id)
     JOIN ${schema}.event_log seed USING (scope_id,generation_id,stream_id,source_id)
     WHERE ${local} AND p.vault=p.token AND p.factory=p.source_id
       AND c.through_block=b.binding_block AND c.through_hash=b.binding_hash
       AND d.through_block=f.binding_block AND d.through_hash=f.binding_hash
       AND e.event_id=p.creation_event_id AND e.kind='PortfolioCreated' AND e.emitter=p.factory
       AND e.block_number=p.launch_block AND seed.event_id=p.seed_event_id AND seed.kind='Deposited'
       AND seed.emitter=p.vault AND seed.block_hash=e.block_hash AND seed.transaction_hash=e.transaction_hash
       AND seed.transaction_index=e.transaction_index AND seed.log_index<e.log_index`,
        key,
      )
    ).rows,
  );
  if (!bindings.success) return mismatch;
  const vaults = new Map<string, Vault>();
  for (const b of bindings.data) {
    vaults.set(b.vault, {
      binding: b,
      state: { supply: 0n, cashBalance: b.version === 5 ? 0n : null, closed: false },
      amounts: b.assets.map(() => 0n),
      changes: [],
      next: 0,
    });
  }
  return ok(vaults);
}

function verifyEvents(
  config: Handoff,
  sources: z.output<typeof source>[],
  checkpoints: z.output<typeof checkpoint>[],
  events: z.output<typeof raw>[],
  vaults: Map<string, Vault>,
): Checked<TradeLog[]> {
  const trades: TradeLog[] = [];
  const seeded = new Set<string>();
  const times = new Map<number, number>();
  let cursor = 0;
  let latest = 0;
  for (const c of checkpoints) {
    const counts: Record<string, number> = {};
    for (const s of sources)
      if (s.start_block <= c.through_block && (s.end_block === null || s.end_block >= c.through_block))
        counts[s.source_id] = 0;
    let lastIndex = -1;
    for (let i = 0; i < c.log_count; i++) {
      const e = events[cursor++];
      if (
        !e ||
        e.height !== c.through_block ||
        e.block !== c.through_hash ||
        e.timestamp !== c.through_timestamp ||
        e.logIndex <= lastIndex ||
        !Object.hasOwn(counts, e.source) ||
        e.id !== eventId(config.scopeId, e.block, e.transaction, e)
      )
        return conflict;
      counts[e.source]++;
      lastIndex = e.logIndex;
      const decoded = decodeLocalLog(e);
      if (decoded.kind === "error" || decoded.value.eventName !== e.kind) return conflict;
      const event = decoded.value;
      switch (event.eventName) {
        case "PortfolioCreated": {
          const launch = vaults.get(event.args.vault.toLowerCase())?.binding;
          if (
            e.address !== e.source ||
            launch?.factory !== e.source ||
            launch.creation_event_id !== e.id ||
            launch.creator !== event.args.creator.toLowerCase() ||
            launch.initial_spend !== event.args.spent
          )
            return mismatch;
          break;
        }
        case "Transfer":
        case "Closed":
        case "FeeCharged":
        case "Deposited":
        case "Redeemed":
        case "CashReinvested": {
          const vault = vaults.get(e.address);
          if (!vault || vault.binding.factory !== e.source || vault.binding.launch_block > e.height) return mismatch;
          if (event.eventName === "Deposited" && !seeded.has(e.address)) {
            if (vault.binding.seed_event_id !== e.id) return mismatch;
            seeded.add(e.address);
          }
          vault.changes.push({ height: e.height, event });
          if (event.eventName === "Transfer" || event.eventName === "Closed" || event.eventName === "FeeCharged")
            continue;
          break;
        }
        case "CreatorRecipientUpdated":
        case "Claimed":
        case "Credited":
        case "PortfolioLaunched":
        case "RouteRegistered":
        case "ClankerMarketRegistered":
          continue;
        default: {
          const unsupported: never = event;
          return err({ code: "INVALID_EVENT", reason: String(unsupported) });
        }
      }
      times.set(e.height, e.timestamp * 1000);
      latest = Math.max(latest, e.timestamp * 1000);
      trades.push({
        blockNumber: e.height,
        blockHash: e.block,
        transactionHash: e.transaction,
        address: e.address,
        topics: e.topics,
        data: e.data,
        removed: false,
        index: e.logIndex,
      });
    }
    if (!isDeepStrictEqual(counts, c.source_counts)) return gap;
  }
  if (cursor !== events.length) return conflict;
  const ledger = accountTrades(trades, new Set(config.scope[2]), times, latest);
  if (ledger.kind === "error" || ledger.value.launches.size !== vaults.size) return conflict;
  for (const [address, launch] of ledger.value.launches) {
    const b = vaults.get(address)?.binding;
    if (
      !b ||
      launch.factory !== b.factory ||
      launch.block !== b.launch_block ||
      launch.supply !== b.initial_shares ||
      launch.isolated !== b.isolated
    )
      return mismatch;
  }
  return ok(trades);
}

// Use retained events to check the sampled quantities at their own heights.
// A missing legacy quantity remains missing. Prices never come from events.
export function matchesBasket(chain: Canonical, mark: Mark, height: number): boolean {
  const vault = chain.vaults.get(mark.address);
  if (!vault || vault.binding.factory !== mark.factory || vault.binding.launch_block > height) return false;
  const { binding, amounts, changes } = vault;
  while (vault.next < changes.length && changes[vault.next].height <= height) {
    const { event } = changes[vault.next++];
    const updated = transition(vault.state, event);
    if (updated.kind === "error") return false;
    vault.state = updated.value;
    if (event.eventName === "Deposited" || event.eventName === "Redeemed" || event.eventName === "CashReinvested") {
      if (amounts.length !== event.args.amounts.length) return false;
      for (const [i, q] of event.args.amounts.entries()) {
        amounts[i] += event.eventName === "Redeemed" ? -q : q;
        if (amounts[i] < 0n) return false;
      }
    }
  }
  const { supply, holdings } = mark.basket;
  if (supply.kind === "some" && BigInt(supply.value) !== vault.state.supply) return false;
  let legs = 0;
  for (const [i, asset] of binding.assets.entries()) {
    const p = holdings[i];
    const child = chain.vaults.get(asset)?.binding;
    const nested = binding.version === 5 && child?.factory === binding.factory;
    legs += nested ? child.assets.length : 1;
    if (
      p?.address.toLowerCase() !== asset ||
      p.kind !== (nested ? "child" : "token") ||
      (p.quantity.kind === "some" && BigInt(p.quantity.value) !== amounts[i])
    )
      return false;
  }
  if (legs !== mark.basket.executionLegs) return false;
  const cash = holdings.slice(amounts.length);
  if (!cash.length) return !vault.state.cashBalance;
  const position = cash[0];
  return (
    binding.version === 5 &&
    cash.length === 1 &&
    position.kind === "cash" &&
    position.address.toLowerCase() === binding.settlement_token &&
    (position.quantity.kind === "none" || BigInt(position.quantity.value) === vault.state.cashBalance)
  );
}
