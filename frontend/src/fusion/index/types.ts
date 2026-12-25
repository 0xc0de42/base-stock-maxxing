import type { Address, BlockRef, ExecutionRoute, TokenMeta } from "../live/types";
import type { VaultRoute } from "../../../../packages/fusion-read/src/vaultRoutes";
export { parseIndexDeployment, type IndexDeployment } from "../../../../packages/fusion-read/src/indexDeployment";

export type IndexRoute = ExecutionRoute | VaultRoute;
export interface IndexHolding {
  token: TokenMeta;
  amount: bigint;
  route: IndexRoute;
  valueUsdc?: bigint;
}
export interface IndexMarket {
  address: Address;
  name: string;
  symbol: string;
  metadataURI: string;
  creator: Address;
  supply: bigint;
  userShares: bigint;
  holdings: IndexHolding[];
  backingUsdc?: bigint;
  cashUsdc?: bigint;
  closed: boolean;
  block: BlockRef;
}
/** Basis points in the allocator's immutable settlement order. */
export type StrategyWeights = readonly [basket: number, creator: number, avantis: number, reserved1: 0, reserved2: 0];
export interface IndexCreateInput {
  name: string;
  symbol: string;
  description: string;
  metadataURI?: string;
  budgetUsdc: string;
  slippagePercent: string;
  picks: Array<{ address: string; weight: string }>;
  draftId?: string;
  fees?: { depositPercent: string; withdrawalPercent: string; accumulationPercent: string; weights?: StrategyWeights };
}
interface FeeAmounts {
  gross: bigint;
  total: bigint;
  protocol: bigint;
  creator: bigint;
  accumulation: bigint;
}
/** V5 includes preview destinations in creator. V6 records each allocator credit separately, even when zero. */
export type IndexFeeQuote = FeeAmounts &
  ({ strategy?: never } | { strategy: { weights: StrategyWeights; avantis: bigint } });
export interface NestedIndexFees {
  childTotal: bigint;
  combinedTotal: bigint;
  effectiveBps: bigint;
}
export interface IndexBinding {
  chainId: number;
  factory: Address;
  account: Address;
  block: BlockRef;
  deadline: bigint;
  manifestHash?: string;
  scope?: string;
}
export interface IndexQuote {
  kind: "create" | "deposit" | "redeem" | "redeemInKind";
  binding: IndexBinding;
  to: Address;
  data: string;
  spender?: Address;
  maxUsdc: bigint;
  estimatedUsdc: bigint;
  shares: bigint;
  rows: Array<{ token: TokenMeta; amount: bigint; route: IndexRoute }>;
  fees?: IndexFeeQuote;
  nestedFees?: NestedIndexFees;
  settlement?: StrategySettlement;
  slippageBps?: bigint;
  predictedVault?: Address;
  fingerprint: string;
  intentId?: string;
}

/** Receipt-verifiable terms. A floor-rounded child remains visible in the parent rows. */
export interface ChildSettlement {
  vault: Address;
  shares: bigint;
  cash: bigint;
  rows: IndexQuote["rows"];
  fees: IndexFeeQuote;
}
export interface StrategySettlement {
  cash: bigint;
  children: ChildSettlement[];
  ordered?: Pick<import("@fusion/catalog-contracts").NestedSimulation, "action" | "parent" | "children">;
}
