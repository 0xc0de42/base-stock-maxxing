import assert from "node:assert/strict";
import type { TransactionEnvelope } from "./browser-globals.js";
export function transactionEnvelope(
  value: unknown,
): TransactionEnvelope & { data: string; value: string } {
  assert(value && typeof value === "object", "Expected a wallet transaction");
  const input = value as Record<string, unknown>;
  assert(
    typeof input.from === "string" && typeof input.to === "string",
    "Expected transaction addresses",
  );
  for (const key of ["data", "value", "gas", "gasPrice", "nonce", "chainId"])
    assert(
      input[key] === undefined || typeof input[key] === "string",
      `Invalid transaction ${key}`,
    );
  return {
    ...input,
    from: input.from,
    to: input.to,
    data: typeof input.data === "string" ? input.data : "0x",
    value: typeof input.value === "string" ? input.value : "0x0",
  };
}
