import { err, ok, type Result } from "@fusion/catalog-contracts";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";
import type { Snapshot } from "../core";
import type { Address, LiveSnapshot } from "./types";

export interface TokenSnapshotIdentity {
  chainId: number;
  address: string;
}
export interface HostReadError {
  code: "INVALID_IDENTITY" | "READ_FAILED" | "CANCELLED" | "UNSUPPORTED" | "NOT_FOUND";
  message: string;
}
export type HostReadResult<T> = Result<T, HostReadError>;
export function validHostIdentity(identity: TokenSnapshotIdentity, chainId: number): boolean {
  return (
    (identity.chainId === chainId || (chainId === ANVIL_CHAIN_ID && identity.chainId === BASE_CHAIN_ID)) &&
    validHostAddress(identity.address)
  );
}
export function validHostAddress(value: string): value is Address {
  return /^0x[0-9a-f]{40}$/i.test(value) && !/^0x0{40}$/i.test(value);
}
/** Translate I/O adapter exceptions into a safe, stable public contract. */
export async function hostRead<T>(
  signal: AbortSignal | undefined,
  read: () => Promise<HostReadResult<T>>,
): Promise<HostReadResult<T>> {
  if (signal?.aborted) return err({ code: "CANCELLED", message: "Read cancelled." });
  try {
    const result = await read();
    return signal?.aborted ? err({ code: "CANCELLED", message: "Read cancelled." }) : result;
  } catch {
    return err(
      signal?.aborted
        ? { code: "CANCELLED", message: "Read cancelled." }
        : { code: "READ_FAILED", message: "The portfolio deployment could not be verified. Refresh and try again." },
    );
  }
}
export function hostSnapshot(live: LiveSnapshot, scope: string, maxSupply: bigint): Snapshot {
  return {
    mode: "live",
    live,
    scope,
    now: live.block.timestamp,
    factory: {
      address: live.factory,
      usd: live.quote.address,
      maxSupply,
      minimumLiquidity: 0n,
      identityReady: false,
      candidates: [],
    },
    assets: {},
    indexes: [],
    user: null,
    dividendsLive: false,
    routerReady: false,
  };
}
export function projectHostSnapshot(
  result: HostReadResult<LiveSnapshot>,
  scope: string,
  maxSupply: bigint,
): HostReadResult<Snapshot> {
  return result.kind === "error" ? result : ok(hostSnapshot(result.value, scope, maxSupply));
}
