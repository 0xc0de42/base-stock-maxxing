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
export type IndexError = { code: "MALFORMED_EVENT" | "UNKNOWN_FACTORY" | "WRONG_TOPIC" };
export type IndexResult<T> = Result<T, IndexError>;
