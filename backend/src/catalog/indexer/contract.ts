import type { Option, PairType, Result } from "@fusion/catalog-contracts";
import type { ClankerVersion } from "../../../../packages/catalog-domain/src/clanker-deployments";
import { BASE_CHAIN_ID } from "../../config/constants";

export interface ClankerLaunch {
  chainId: typeof BASE_CHAIN_ID;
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
  /** None until it has been read. The launch event names it from v4 on; earlier launches need
   * their LP position. */
  pairType: Option<PairType>;
}
export type IndexError =
  | {
      code:
        | "STALE_REVISION"
        | "INVALID_QUERY"
        | "UNKNOWN_FACTORY"
        | "WRONG_TOPIC"
        | "MALFORMED_EVENT"
        | "INVALID_RESPONSE"
        | "WRONG_CHAIN"
        | "THROTTLED"
        | "TIMEOUT"
        | "REORG"
        | "CONFLICTING_EVENT"
        | "NO_LAUNCH"
        | "INDEXING"
        | "INCOMPLETE_RECEIPTS";
    }
  | { code: "RANGE_LIMIT"; limit: Option<number> }
  /** A request failed. The cause is what the launch provider's request threw, if it threw. */
  | { code: "RPC_FAILURE"; cause?: unknown }
  /** The database failed or holds a row that doesn't decode, with the reason. */
  | { code: "STORAGE"; cause: unknown }
  /** A defect in a background job, with what it threw. */
  | { code: "UNEXPECTED"; cause: unknown };
export type IndexResult<T> = Result<T, IndexError>;
/** A launch listed even when it lies below the index start block. The transaction names the
 * receipt that must prove it; the approval itself is never evidence of a launch. */
export interface ApprovedLaunch {
  token: string;
  transactionHash: string;
  blockNumber: number;
}
/** A hinted receipt at or before the pin that can never yield an indexed launch: it emits no
 * Clanker launch, or its launch is unapproved and lies below the index start block. */
export interface ExcludedReceipt {
  transactionHash: string;
  blockNumber: number;
  reason: "NO_LAUNCH" | "BELOW_START";
}
/** Receipts of one batch, split into indexable launches and permanently excluded hashes. */
export interface ReceiptBatch {
  launches: ClankerLaunch[];
  excluded: ExcludedReceipt[];
}
export interface BlockRange {
  from: number;
  to: number;
}
export interface Checkpoint extends BlockRange {
  hash: string;
}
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
  position(query: LaunchFilter & { sort?: "newest" | "name" }, address: string): IndexResult<Option<number>>;
  beforeName(query: LaunchFilter, name: string, address: string): IndexResult<number>;
  beforePosition(
    query: LaunchFilter,
    position: Pick<ClankerLaunch, "blockNumber" | "transactionIndex" | "logIndex" | "token">,
  ): IndexResult<number>;
  lookup(revision: number, addresses: readonly string[]): IndexResult<ClankerLaunch[]>;
}
/** A launch whose buy and sell check passed at `block`, for one local deployment. */
export interface RoutePass {
  token: string;
  block: { number: number; hash: string };
}
/** Passing checks of approved launches, oldest first. They outlive a backend restart. */
export interface RoutePassStore {
  all(): IndexResult<RoutePass[]>;
  save(pass: RoutePass): IndexResult<void>;
  remove(token: string): IndexResult<void>;
  clear(): IndexResult<void>;
}
export interface ClankerIndex {
  /** Lowest scanned block. Coverage, gaps and scans ignore everything below it, and so do
   * listings, apart from approved launches. */
  readonly fromBlock: number;
  /** Whether a launch may be recorded and listed: at or above `fromBlock`, or approved. */
  accepts(launch: Pick<ClankerLaunch, "token" | "transactionHash" | "blockNumber">): boolean;
  reader: ClankerReader;
  routePasses(deploymentId: string): RoutePassStore;
  close(): IndexResult<void>;
  record(launches: readonly ClankerLaunch[], checkpoint?: Checkpoint): IndexResult<void>;
  /** Listed launches without a pair type, newest first, leaving out the `skip` tokens. */
  unpaired(limit: number, skip: readonly string[]): IndexResult<ClankerLaunch[]>;
  /** Fills in the pair type of a recorded launch. Does nothing if a reorg removed it meanwhile. */
  savePair(launch: Pick<ClankerLaunch, "blockHash" | "logIndex">, pairType: PairType): IndexResult<void>;
  /** Remembers hinted receipts that are out of scope for this pin, so they are not read again. */
  exclude(receipts: readonly ExcludedReceipt[]): IndexResult<void>;
  /** The given hashes that are remembered as out of scope under the current start block. */
  excluded(hashes: readonly string[]): IndexResult<Set<string>>;
  latest(): IndexResult<Option<Checkpoint>>;
  rewind(from: number): IndexResult<void>;
  observeHead(target: number): IndexResult<void>;
  failed(range: BlockRange, reason: IndexError, retryAt: number): IndexResult<void>;
  nextRange(width: number, priorityBlock: number | "historical", now: number): IndexResult<Option<BlockRange>>;
}
