import { MaxUint256, isAddress } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Address } from "../../../packages/fusion-read/src/types";

/** The RPC answered, but not with what the contract should return. */
export interface InvalidRpcData {
  code: "RPC_INVALID_DATA";
}

export const rpcAddress = z.custom<Address>((value) => typeof value === "string" && isAddress(value));
export const rpcUint = z.bigint().nonnegative().max(MaxUint256);
export const rpcText = (maxLength: number) => z.string().min(1).max(maxLength);

export function decodeRpc<T>(schema: z.ZodType<T>, input: unknown): Result<T, InvalidRpcData> {
  const decoded = schema.safeParse(input);
  return decoded.success ? ok(decoded.data) : err({ code: "RPC_INVALID_DATA" });
}

/** False for anything that isn't an address. */
export function sameAddress(value: unknown, expected: string): boolean {
  const decoded = rpcAddress.safeParse(value);
  return decoded.success && decoded.data.toLowerCase() === expected.toLowerCase();
}
