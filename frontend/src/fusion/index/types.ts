import { getAddress, ZeroAddress } from "ethers";
import type { Address, BlockRef, ExecutionRoute, TokenMeta } from "../live/types";
import { parseExecutionRoute } from "../live/executionRoutes";

export interface IndexDeployment {
  schemaVersion: 1;
  issuanceModel: "deposit";
  executionVersion: 2;
  chainId: 31337 | 8453;
  settlementToken: Address;
  deploymentBlock: number;
  contracts: { factory: Address; implementation: Address; executor: Address };
  assets?: Array<{ address: Address; label?: string; route?: ExecutionRoute }>;
}
const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid index deployment.");
  return v as Record<string, unknown>;
};
const address = (v: unknown): Address => {
  if (typeof v !== "string") throw new Error("Missing deployment address.");
  const a = getAddress(v) as Address;
  if (a === ZeroAddress) throw new Error("Placeholder deployment address.");
  return a;
};
export function parseIndexDeployment(value: unknown): IndexDeployment {
  const v = record(value), c = record(v.contracts);
  if (v.issuanceModel !== "deposit" || v.executionVersion !== 2 || v.schemaVersion !== 1 ||
      (v.chainId !== 31337 && v.chainId !== 8453) || typeof v.deploymentBlock !== "number" ||
      !Number.isSafeInteger(v.deploymentBlock) || v.deploymentBlock < 0) throw new Error("Unsupported index deployment.");
  const assets = v.assets === undefined ? undefined : (() => {
    if (!Array.isArray(v.assets)) throw new Error("Invalid asset list.");
    return v.assets.map(item => { const a = record(item); return { address: address(a.address),
      ...(typeof a.label === "string" ? { label: a.label } : {}), ...(a.route ? { route: parseExecutionRoute(a.route) } : {}) }; });
  })();
  if (address(v.settlementToken).toLowerCase() !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") throw new Error("Index funding requires canonical Base USDC.");
  return { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: v.chainId,
    settlementToken: address(v.settlementToken), deploymentBlock: v.deploymentBlock,
    contracts: { factory: address(c.factory), implementation: address(c.implementation), executor: address(c.executor) }, assets };
}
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
