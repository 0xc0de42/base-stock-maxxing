import { logger } from "../../config/logger";
import type { Address, BlockRef } from "./types";
export { checkIndexLaunchReceipt } from "./indexReceipt";

export interface LaunchEvidence {
  share: Address;
  vault: Address;
  factory: Address;
  account: Address;
  chainId: number;
  issuanceModel: "deposit";
  hash: string;
  block: BlockRef;
  poolId?: string;
}
export type LaunchEvent = { state: "verified" | "reorged"; evidence: LaunchEvidence };
const listeners = new Set<(event: LaunchEvent) => void>();
export function subscribeLaunchEvidence(listener: (event: LaunchEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function publishLaunchEvidence(event: LaunchEvent): void {
  for (const listener of listeners) {
    try {
      listener(structuredClone(event));
    } catch (error) {
      logger.error("launch.subscriber.failed", { error });
    }
  }
}
