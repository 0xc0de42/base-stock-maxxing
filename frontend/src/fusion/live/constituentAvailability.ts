import type { AbstractProvider } from "ethers";
import type { Address, BlockRef } from "./types";

export class ConstituentAvailabilityError extends Error {
  constructor(public readonly code: "ABSENT" | "NETWORK" | "SNAPSHOT" | "READ_FAILED", message: string) {
    super(message); this.name = "ConstituentAvailabilityError";
  }
}
export function isRetryableConstituentError(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return code === "READ_FAILED" || code === "SNAPSHOT" || ["NETWORK_ERROR", "SERVER_ERROR", "TIMEOUT", "UNKNOWN_ERROR"].includes(code ?? "");
}
/** Only a successful empty-code read at an unchanged block proves absence. */
export async function requireConstituentAtSnapshot(provider: AbstractProvider, chainId: number, token: Address, block: BlockRef) {
  try {
    if (![8453, 31337].includes(chainId) || (await provider.getNetwork()).chainId !== BigInt(chainId))
      throw new ConstituentAvailabilityError("NETWORK", "Network mismatch. Switch to the portfolio's configured network and retry.");
    if ((await provider.getBlock(block.number))?.hash !== block.hash)
      throw new ConstituentAvailabilityError("SNAPSHOT", "Constituent snapshot changed or is unavailable. Refresh eligibility and retry.");
    const code = await provider.getCode(token, block.number);
    if ((await provider.getBlock(block.number))?.hash !== block.hash)
      throw new ConstituentAvailabilityError("SNAPSHOT", "Constituent snapshot changed during the code read. Refresh eligibility and retry.");
    if (code === "0x") throw new ConstituentAvailabilityError("ABSENT",
      `Unavailable on this ${chainId === 31337 ? "fork " : ""}snapshot (block ${block.number}). No contract code at ${token}. Remove this asset or use a fixture after its deployment.`);
    if (!/^0x(?:[0-9a-f]{2})+$/i.test(code)) throw new Error("Invalid code response");
  } catch (error) {
    if (error instanceof ConstituentAvailabilityError) throw error;
    throw new ConstituentAvailabilityError("READ_FAILED", "Could not read constituent availability from RPC. Retry when connectivity returns; absence has not been confirmed.");
  }
}
