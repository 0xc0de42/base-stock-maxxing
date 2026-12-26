import { err, ok, type Result } from "@fusion/catalog-contracts";
import { getAddress, Interface, keccak256, toUtf8Bytes } from "ethers";
import { EXECUTOR_ABI, FACTORY_ABI, GUARD_ABI, VAULT_ABI } from "./abi";
import type { Address } from "./types";

/** Why a typed value was refused. The message is the text the visitor sees. */
export interface InputFailure<Code extends string> {
  code: Code;
  message: string;
}
export type AmountFailure = InputFailure<
  "UNSUPPORTED_DECIMALS" | "INVALID_AMOUNT" | "TOO_MANY_DECIMALS" | "AMOUNT_OUT_OF_RANGE"
>;

export function asAddress(value: string): Address {
  return getAddress(value) as Address;
}
export function parseAddress(text: string): Result<Address, InputFailure<"INVALID_ADDRESS">> {
  try {
    return ok(asAddress(text));
  } catch (error) {
    return err({ code: "INVALID_ADDRESS", message: errorMessage(error) });
  }
}
export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
export function checkRawAmount(value: bigint, label = "amount", allowZero = false): Result<bigint, AmountFailure> {
  if (typeof value !== "bigint" || value < 0n || (!allowZero && value === 0n) || value >= 1n << 256n)
    return err({
      code: "AMOUNT_OUT_OF_RANGE",
      message: `${label} must be ${allowZero ? "a nonnegative" : "a positive"} raw-unit bigint`,
    });
  return ok(value);
}
export function parseTokenAmount(text: string, decimals: number): Result<bigint, AmountFailure> {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    return err({ code: "UNSUPPORTED_DECIMALS", message: "Unsupported token decimals" });
  if (!/^(?:\d+)(?:\.\d+)?$/.test(text.trim()))
    return err({ code: "INVALID_AMOUNT", message: "Enter a nonnegative decimal amount" });
  const [whole, fraction = ""] = text.trim().split(".");
  if (fraction.length > decimals)
    return err({ code: "TOO_MANY_DECIMALS", message: `This token supports at most ${decimals} decimal places` });
  return checkRawAmount(
    BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0"),
    "amount",
    true,
  );
}
export function formatTokenAmount(raw: bigint, decimals: number): string {
  // defect: formatting requires validated token metadata or a fixed display precision.
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Unsupported token decimals");
  const negative = raw < 0n;
  const digits = (negative ? -raw : raw).toString().padStart(decimals + 1, "0");
  if (decimals === 0) return `${negative ? "-" : ""}${digits}`;
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -decimals)}${fraction ? "." + fraction : ""}`;
}
function stableStringify(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (typeof v === "bigint") return { $bigint: v.toString() };
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, x]) => [k, canonical(x)]),
      );
    // defect: a plan fingerprint can only contain serializable data and bigint values.
    if (typeof v === "function" || typeof v === "symbol") throw new Error("Plan contains unsupported data");
    return v;
  };
  return JSON.stringify(canonical(value));
}
export function hashValue(value: unknown): string {
  return keccak256(toUtf8Bytes(stableStringify(value)));
}
const knownErrors = new Interface(
  [...FACTORY_ABI, ...VAULT_ABI, ...EXECUTOR_ABI, ...GUARD_ABI].filter((fragment) => fragment.type === "error"),
);
const friendlyErrors: Record<string, string> = {
  DispatchRequired: "Collect the pending native venue revenue from Treasury, then prepare issuance again.",
  PriceUnavailable:
    "No usable V3 reference price is available. Treasury execution requires a canonical reference pool with at least 30 minutes of observations, a recent observation and sufficient active liquidity. In-kind issuance and redemption remain available.",
  PriceDeviation:
    "The reference pool's spot price differs from its 30-minute average by more than the allowed 2%. Treasury execution is blocked; prepare again when the reference passes.",
  Slippage:
    "Execution exceeds the reviewed input/output or treasury price/liquidity limits. Prepare a fresh preview and review the limits.",
  InvalidRoute:
    "The configured swap route is not accepted by this deployment's executor. Use in-kind operations or a portfolio with reviewed routes.",
  Inactive: "This portfolio is not active for the requested operation.",
  Unauthorized: "The connected account is not authorized for this operation.",
  BackingMismatch: "The contract's backing or exact-transfer invariant failed. Execution was blocked.",
  BalanceMismatch:
    "A token transfer did not match the executor's exact expected balance change. Execution was blocked.",
};
function decodeKnownError(value: unknown, depth = 0): string | undefined {
  if (depth > 5) return undefined;
  if (typeof value === "string" && /^0x[0-9a-f]{8,}$/i.test(value)) {
    try {
      const parsed = knownErrors.parseError(value);
      return parsed ? friendlyErrors[parsed.name] : undefined; // expected: Unknown revert bytes fall through to the provider message.
    } catch {
      return undefined;
    }
  }
  if (value && typeof value === "object") {
    const candidate = value as Record<string, unknown>;
    for (const key of ["data", "error", "info", "cause"]) {
      const decoded = decodeKnownError(candidate[key], depth + 1);
      if (decoded) return decoded;
    }
  }
  return undefined;
}
export function errorMessage(error: unknown): string {
  const decoded = decodeKnownError(error);
  if (decoded) return decoded;
  const e = error as { shortMessage?: string; reason?: string; message?: string };
  const rpc = error as { error?: { message?: string }; info?: { error?: { message?: string } } };
  const detail =
    e?.shortMessage === "could not coalesce error"
      ? rpc.error?.message || rpc.info?.error?.message || "The RPC provider could not complete the request."
      : e?.shortMessage;
  return String(e?.reason || detail || e?.message || "Contract read or simulation failed")
    .replace(/https?:\/\/\S+/g, "[RPC endpoint]")
    .slice(0, 600);
}
