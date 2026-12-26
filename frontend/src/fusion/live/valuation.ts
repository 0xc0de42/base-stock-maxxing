import { none, some, type Option } from "@fusion/catalog-contracts";
import type { BlockRef, LiveMarket, LiveSnapshot, ReadinessIssue } from "./types";

export {
  BASE_POOL_MANAGER,
  V4_EXTSLOAD_ABI,
  poolIdOf,
  v4PoolStateSlots,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
} from "../../../../packages/fusion-read/src/spot";
export type { SpotRatio, V4SpotState } from "../../../../packages/fusion-read/src/spot";
export interface SpotValuation {
  basis: "v4-spot" | "registered-pool-spot" | "recursive-backing" | "unavailable";
  block: BlockRef;
  /** All amounts are raw settlement-token units, not USD. */
  assetValuesQuote: Array<bigint | undefined>;
  strategyCashQuote: bigint;
  backingQuote?: bigint;
  /** Raw settlement units per ONE whole share (10^shareDecimals). */
  navQuote?: bigint;
  /** Pool spot mark per ONE whole share, excluding fees and price impact. */
  poolPriceQuote?: bigint;
  warnings: ReadinessIssue[];
}

export {
  MARKET_BRIDGE_FEES,
  bridgeSpot,
  registeredLaunchSpot,
} from "../../../../packages/fusion-read/src/registeredSpot";

/** The market's valuation, unless it was read at another block than the snapshot. */
export function marketMark(snapshot: LiveSnapshot, market: LiveMarket): Option<SpotValuation> {
  const mark = market.valuation;
  return mark?.block.hash === snapshot.block.hash && mark.block.number === snapshot.block.number ? some(mark) : none();
}
