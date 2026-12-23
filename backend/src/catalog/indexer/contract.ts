import type { Option, Result } from "@fusion/catalog-contracts";
import type { ClankerVersion } from "../../../../packages/catalog-domain/src/clanker-deployments";

export interface ClankerLaunch {
  chainId: 8453;
  token: string;
  factory: string;
  version: ClankerVersion;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  name: Option<string>;
  symbol: Option<string>;
  positionId: Option<string>;
}
export type IndexError = {
  code: "STALE_REVISION" | "INVALID_QUERY" | "STORAGE" | "UNKNOWN_FACTORY" | "WRONG_TOPIC" |
    "MALFORMED_EVENT" | "INVALID_RESPONSE" | "WRONG_CHAIN" | "THROTTLED" | "RPC_FAILURE" |
    "TIMEOUT" | "REORG" | "CONFLICTING_EVENT" | "NO_LAUNCH" | "INDEXING" | "INCOMPLETE_RECEIPTS" | "UNEXPECTED";
} | { code: "RANGE_LIMIT"; limit: Option<number> };
export type IndexResult<T> = Result<T, IndexError>;
export interface BlockRange { from: number; to: number }
export interface Checkpoint extends BlockRange { hash: string }
export interface IndexStatus {
  revision: number;
  total: number;
  complete: boolean;
  target: Option<number>;
  newest: Option<number>;
  contiguousThrough: Option<number>;
  oldestGap: Option<BlockRange>;
  lag: Option<number>;
  retries: number;
  failedRanges: number;
  coveredRanges: { start: number; end: number }[];
  failures: { start: number; end: number; reason: string; retryAt: number }[];
}
export interface LaunchFilter {
  revision: number;
  search: string;
  exclude?: readonly string[];
  preferThroughBlock?: number;
}
export interface LaunchSearch extends LaunchFilter {
  limit: number;
  offset: number;
  sort?: "newest" | "name";
  throughBlock?: number;
}
export interface ClankerReader {
  status(): IndexResult<IndexStatus>;
  search(query: LaunchSearch): IndexResult<ClankerLaunch[]>;
  count(query: LaunchFilter): IndexResult<number>;
  position(query: LaunchFilter & {sort?: "newest" | "name"}, address: string): IndexResult<Option<number>>;
  beforeName(query: LaunchFilter, name: string, address: string): IndexResult<number>;
  beforePosition(query: LaunchFilter, position: Pick<ClankerLaunch, "blockNumber" | "transactionIndex" | "logIndex" | "token">): IndexResult<number>;
  lookup(revision: number, addresses: readonly string[]): IndexResult<ClankerLaunch[]>;
}
export interface ClankerIndex {
  /** Lowest indexed block. Coverage, gaps, scans and listings ignore everything below it. */
  readonly fromBlock: number;
  reader: ClankerReader;
  close(): IndexResult<void>;
  record(launches: readonly ClankerLaunch[], checkpoint?: Checkpoint): IndexResult<void>;
  latest(): IndexResult<Option<Checkpoint>>;
  rewind(from: number): IndexResult<void>;
  observeHead(target: number): IndexResult<void>;
  failed(range: BlockRange, reason: IndexError, retryAt: number): IndexResult<void>;
  nextRange(width: number, priorityBlock: number | "historical", now: number): IndexResult<Option<BlockRange>>;
}
