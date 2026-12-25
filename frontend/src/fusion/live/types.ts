import type { Venue } from "../../../../packages/fusion-read/src/types";

export type Address = `0x${string}`;
export interface BlockRef {
  number: number;
  hash: string;
  timestamp: number;
}
export interface TokenMeta {
  address: Address;
  decimals: number;
  symbol: string;
  name: string;
}
export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}
export type ExecutionRoute = { kind: "v4"; pools: PoolKey[] } | { kind: "v3"; tokens: Address[]; fees: number[] };
export interface RevenueConfig {
  denominator: number;
  accumulation: number;
  retirement: number;
  minStrategyQuote: bigint;
}
export interface ReadinessIssue {
  code: string;
  message: string;
}
export interface RevenueAmounts {
  creator: bigint;
  accumulation: bigint;
  retirement: bigint;
}
export interface LiveMarket {
  metadataURI?: string;
  issuanceModel?: "deposit";
  valuation?: import("./valuation").SpotValuation;
  factory?: Address;
  launchTimestamp?: number;
  venue: Venue;
  vault: Address;
  token: TokenMeta;
  creator: Address;
  launchBlock: number;
  launchedAt?: number;
  assets: TokenMeta[];
  collateral: bigint[];
  routes: Record<string, PoolKey[]>;
  executionRoutes?: Record<string, ExecutionRoute>;
  pool: PoolKey;
  maxSupply: bigint;
  outstanding: bigint;
  inventory: bigint;
  creatorCredit: bigint;
  accumulationCash: bigint;
  retirementCash: bigint;
  pending: RevenueAmounts;
  unclaimedRevenue: bigint | null;
  revenue: RevenueConfig;
  lastAccumulation: number;
  lastRetirement: number;
  buyFeeBps: number;
  closed: boolean;
  userShares?: bigint;
  warnings: ReadinessIssue[];
}
export interface LiveSnapshot {
  activityKeys?: string[];
  deployments?: Partial<Record<Venue, LiveSnapshot>>;
  registeredTokens?: Address[];
  issuanceModel?: "deposit";
  venue: Venue;
  chainId: number;
  factory: Address;
  block: BlockRef;
  quote: TokenMeta;
  markets: LiveMarket[];
  account?: Address;
  quoteBalance?: bigint;
  nativeBalance?: bigint;
  warnings: ReadinessIssue[];
}
export type ProgressStage =
  | "validating"
  | "approving"
  | "approval_confirming"
  | "simulating"
  | "writing"
  | "confirming"
  | "success"
  | "replaced"
  | "cancelled"
  | "failed";
export type TransactionStatus = "confirmed" | "reverted" | "replaced" | "cancelled";
export interface Progress {
  stage: ProgressStage;
  hash?: string;
  token?: Address;
  message?: string;
  /** Terminal status of the wallet operation; never infer success from a different-call replacement. */
  transactionStatus?: TransactionStatus;
  /** Original submitted hash superseded by hash, when the wallet replaces its nonce. */
  replacedHash?: string;
}
export interface QuickBuyProgress extends Progress {
  kind: "approval" | "swap" | "settlement";
  expectedOut?: bigint;
  minOut?: bigint;
  decimals?: number;
  received?: bigint;
  route?: string;
}
