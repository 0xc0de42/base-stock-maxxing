import type { Address, FactoryState } from "./core";

/** Synthetic identifiers only: these do not predict deployed contract addresses. */
export function predictToken(_factory: FactoryState, salt: Address): Address {
  return `0x${salt.slice(-40).padStart(40, "0")}`;
}
export async function mineSalt(
  _factory: FactoryState,
  seed: string,
  onProgress: (tried: number) => void,
  isCancelled: () => boolean,
): Promise<Address | null> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)));
  if (isCancelled()) return null;
  onProgress(1);
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
