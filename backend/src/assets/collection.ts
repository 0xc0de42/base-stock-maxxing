import type {
  AssetLoadError,
  AssetLoadQuery,
  AssetRow,
  AssetSource,
  AssetSourceHealth,
  ExecutionContext,
  Result,
} from "@fusion/catalog-contracts";
import type { RegistrationPositions } from "./registry";

export interface LaunchHint {
  token: string;
  factory: string;
  txHash: string;
}
export interface AssetCollection {
  /** A change invalidates every continuation for this source set. */
  eligibilityRevision?: string;
  /** False while an indexed Clanker still lacks a conclusive check. Source health describes the listing. */
  eligibilityComplete?: boolean;
  launchHints?: LaunchHint[];
  clankerRanking?: string[];
  registrationPositions?: RegistrationPositions;
  dataRevision: string;
  rows: AssetRow[];
  sources: AssetSourceHealth[];
  createdAtMs: number;
  execution: ExecutionContext;
}
interface CollectionRequest {
  scope: AssetLoadQuery["scope"];
  /** Every source when absent. */
  sources?: AssetSource[];
  includeTrending?: boolean;
  /** Return only these tokens, in this order. */
  addresses?: string[];
}
export type CollectionRead = (request: CollectionRequest) => Promise<Result<AssetCollection, AssetLoadError>>;
