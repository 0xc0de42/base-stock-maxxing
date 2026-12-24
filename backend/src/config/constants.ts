/** Fixed values that are not settings. Settings are in `env.ts`. */

// Chains
/** Base mainnet: the chain that every listed asset and launch belongs to. */
export const BASE_CHAIN_ID = 8453 as const;
/** The local Anvil fork of Base, where the demo contracts are deployed. */
export const ANVIL_CHAIN_ID = 31337 as const;
