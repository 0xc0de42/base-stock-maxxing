import type { Venue } from "../../frontend/src/fusion/live/types";
export interface DeploymentReceipt {
  contract: string;
  address: string;
  hash: string;
  blockNumber: number;
  blockHash: string;
  gasUsed?: string;
}
export interface DeploymentRecord extends Record<string, unknown> {
  schemaVersion: number;
  status: string;
  venue: Venue;
  chainId: number;
  executionVersion?: number;
  settlementToken: string;
  maxSupply: bigint | string;
  contracts: Record<string, string>;
  native: Record<string, string>;
  allowedHooks: string[];
  referenceFee: number;
  launchpadId?: bigint | string;
  deploymentBlock?: number;
  fork?: { chainId: number; blockNumber: number; blockHash: string };
  receipts?: DeploymentReceipt[];
  quickBuyRouter?: string;
  usdtRouter?: string;
  quickBuyRouterReceipt?: DeploymentReceipt;
  usdtRouterReceipt?: DeploymentReceipt;
  pendingTransaction?: { contract: string; hash: string; nonce: number };
}
