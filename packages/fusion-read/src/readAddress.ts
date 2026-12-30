import { getAddress } from "ethers/address";
import type { Address } from "./types";
export const asAddress = (value: string): Address => getAddress(value) as Address;
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export const errorMessage = (error: unknown): string => error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[RPC endpoint]").slice(0, 600) : "Contract read failed";
