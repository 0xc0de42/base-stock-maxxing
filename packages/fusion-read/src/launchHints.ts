import type { Address } from "./types";
export interface LaunchHints { lookup(token: Address): Promise<{factory: Address; txHash: `0x${string}`} | undefined>; forget(token: Address): void; }
