import type { Address, BlockRef, ExecutionRoute, TokenMeta } from "../live/types";
export { parseIndexDeployment, type IndexDeployment } from "../../../../packages/fusion-read/src/indexDeployment";

export interface IndexHolding { token: TokenMeta; amount: bigint; route: ExecutionRoute; valueUsdc?: bigint }
export interface IndexMarket {
  address: Address; name: string; symbol: string; metadataURI: string; creator: Address;
  supply: bigint; userShares: bigint; holdings: IndexHolding[]; backingUsdc?: bigint; closed: boolean; block: BlockRef;
}
export interface IndexCreateInput { name: string; symbol: string; description: string; metadataURI?: string; budgetUsdc: string; slippagePercent: string; picks: Array<{ address: string; weight: string }> }
export interface IndexBinding { chainId: number; factory: Address; account: Address; block: BlockRef; deadline: bigint }
export interface IndexQuote {
  kind: "create" | "deposit" | "redeem" | "redeemInKind";
  binding: IndexBinding; to: Address; data: string; spender?: Address; maxUsdc: bigint; estimatedUsdc: bigint;
  shares: bigint; rows: Array<{ token: TokenMeta; amount: bigint; route: ExecutionRoute }>;
  predictedVault?: Address; fingerprint: string;
}
