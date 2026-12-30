import { BASE_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "./constants";
import { isLiveBuild } from "./publicEnv";

/** For the log: why a live build refused its deployment. */
export const LIVE_CHAIN_ONLY = `The live app serves Base mainnet (chain ${BASE_CHAIN_ID}) only.`;

/** Whether this build may show a deployment on `chainId`. Local and staging builds also accept the fork. */
export function servesChain(chainId: number): boolean {
  return isLiveBuild() ? chainId === BASE_CHAIN_ID : SUPPORTED_CHAIN_IDS.includes(chainId);
}
