import { err, ok, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import type { Hex } from "viem";

export type ConsumerError =
  | { code: "DATABASE_IO"; reason: string }
  | {
      code:
        | "INVALID_OPTIONS"
        | "PONDER_READ"
        | "PONDER_NOT_READY"
        | "PONDER_DISCONNECTED"
        | "READ_TIMEOUT"
        | "HEAD_UNAVAILABLE"
        | "INVALID_HEAD"
        | "INVALID_CHECKPOINT"
        | "INVALID_PAGE"
        | "GROUP_TOO_LARGE"
        | "COVERAGE_GAP"
        | "INVALID_TRADE_HISTORY"
        | "CLOCK_REGRESSION"
        | "INVALID_MARK"
        | "INVALID_CURSOR"
        | "INVALID_JOB"
        | "STALE_BATCH"
        | "STALE_LEASE"
        | "STOPPED"
        | "SHUTDOWN_TIMEOUT";
    };

export type Outcome<T> = Result<T, ConsumerError>;
export type Phase = "beforeCommit" | "afterCommit" | "leased" | "published";
export type PhaseListener = (phase: Phase, eventIds: readonly string[]) => void;
export interface Scope {
  readonly scopeId: string;
  readonly generationId: string;
}

export const uint = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,77})$/)
  .transform(BigInt)
  .pipe(z.bigint().max(2n ** 256n - 1n));
export const hash = z.custom<Hex>((v) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v));
export const address = z.custom<Hex>((v) => typeof v === "string" && /^0x[0-9a-f]{40}$/.test(v));
const index = z.int().nonnegative();
const stream = z.object({ scopeId: z.string(), generationId: z.string(), streamId: z.literal("local") });
const boundary = stream.extend({ fromBlock: uint, throughBlock: uint, throughHash: hash });
const head = boundary.extend({ revision: uint }).refine((row) => row.fromBlock <= row.throughBlock);
export type Head = z.output<typeof head>;

export const checkpoint = boundary
  .extend({
    throughTimestamp: uint,
    previousHash: hash.nullable(),
    logCount: index,
    sourceCounts: z.record(address, index),
  })
  .refine((row) => {
    const counts = Object.values(row.sourceCounts);
    return (
      row.fromBlock === row.throughBlock &&
      counts.length > 0 &&
      counts.reduce((total, count) => total + count, 0) === row.logCount
    );
  });
export type Checkpoint = z.output<typeof checkpoint>;

export const eventLog = stream.extend({
  eventId: hash,
  sourceId: address,
  blockNumber: uint,
  blockHash: hash,
  blockTimestamp: uint,
  transactionHash: hash,
  transactionIndex: index,
  logIndex: index,
  emitter: address,
  kind: z.enum([
    "PortfolioCreated",
    "Deposited",
    "Redeemed",
    "CashReinvested",
    "Transfer",
    "Closed",
    "FeeCharged",
    "Credited",
    "Claimed",
    "CreatorRecipientUpdated",
    "PortfolioLaunched",
    "RouteRegistered",
    "ClankerMarketRegistered",
  ]),
  topics: z.array(hash).min(1).max(4),
  data: z.string().regex(/^0x(?:[0-9a-f]{2})*$/),
});
export type EventLog = z.output<typeof eventLog>;

export function sameScope(a: Scope, b: Scope): boolean {
  return a.scopeId === b.scopeId && a.generationId === b.generationId;
}

export function parseHead(value: unknown, scope: Scope): Outcome<Head> {
  const parsed = z.array(head).max(1).safeParse(value);
  if (!parsed.success) return err({ code: "INVALID_HEAD" });
  const row = parsed.data[0];
  if (!row) return err({ code: "HEAD_UNAVAILABLE" });
  return sameScope(row, scope) ? ok(row) : err({ code: "INVALID_HEAD" });
}

export interface Anchor {
  block: bigint;
  hash: string;
}

export interface Position {
  transactionIndex: number;
  logIndex: number;
}

export interface PartialBlock extends Anchor, Position {
  consumed: number;
}

export interface Cursor {
  through: Option<Anchor>;
  partial: Option<PartialBlock>;
  version: bigint;
  epoch: bigint;
}

export interface Page {
  target: Checkpoint;
  logs: EventLog[];
  partial: Option<PartialBlock>;
}
