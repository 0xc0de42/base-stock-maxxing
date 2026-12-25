/** Fixed values that are not settings, and that the browser may see. Settings are in `env.ts` and `publicEnv.ts`. */

// Chains
/** Base mainnet: the chain that every listed asset and launch belongs to. */
export const BASE_CHAIN_ID = 8453;
/** The local Anvil fork of Base, where the demo contracts are deployed. */
export const ANVIL_CHAIN_ID = 31337;
/** The chains a deployment may be on. */
export const SUPPORTED_CHAIN_IDS: readonly number[] = [BASE_CHAIN_ID, ANVIL_CHAIN_ID];
