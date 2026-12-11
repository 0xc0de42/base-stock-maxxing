export type Address = `0x${string}`;
export interface BlockRef { number: number; hash: string; timestamp: number }
export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
export type ExecutionRoute = { kind: "v4"; pools: PoolKey[] } | { kind: "v3"; tokens: Address[]; fees: number[] };

export type Venue = "clanker" | "bankr";
export interface DeploymentManifest {
  schemaVersion?: number;
  executionVersion?: 2;
  executionEnabled?: boolean;
  venue: Venue;
  chainId: number;
  settlementToken: Address;
  usdtRouter?: Address;
  quickBuyRouter?: Address;
  maxSupply: string;
  deploymentBlock?: number;
  block?: { number: number; hash?: string; timestamp?: number };
  receipts?: Array<{ contract: string; blockNumber: number; address?: string }>;
  contracts: { factory: Address; implementation: Address; adapter: Address; executor: Address; guard: Address; inventory: Address };
  native: Record<string, string>;
  allowedHooks?: Address[];
  referenceFee?: number;
  launchpadId?: string;
  assets?: Array<{ address: Address; routes?: PoolKey[]; label?: string; exactTransferReviewed?: boolean; assetClass?: "stock" | "crypto"; issuer?: string }>;
}
