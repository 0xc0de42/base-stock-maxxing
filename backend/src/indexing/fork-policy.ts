import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  fork,
  readiness,
  verifier,
  type ForkProfile,
} from "../../../packages/catalog-contracts/src/fork-operations.js";
export type { ForkProfile };

// The listener comes from the bound Unix socket, never a header or query.
export function allowsStatusRead(
  listener: "health" | "runtime" | "deployment",
  method: string,
  target: string,
): boolean {
  if (method !== "GET") return false;
  if (target === "/api/v1/health") return listener === "health" || listener === "deployment";
  if (target === "/api/v1/runtime") return listener === "runtime" || listener === "deployment";
  return false;
}

export function parseForkProfile(input: unknown): Result<ForkProfile, { code: "INVALID_FORK_PROFILE" }> {
  const parsed = fork.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_FORK_PROFILE" });
}

export function allowsApprovalEvidence(expected: ForkProfile, current: unknown): boolean {
  const parsed = parseForkProfile(current);
  return expected.profile === "stage" && parsed.kind === "ok" && isDeepStrictEqual(expected, parsed.value);
}

// The API withdraws the row when the launcher or signer goes away. Only a
// read-only simulation may use it. A write requires fresh launcher checks.
export function simulationVerifier(
  expected: unknown,
  row: unknown,
  nowMs: number,
): Result<string, { code: "VERIFIER_UNAVAILABLE" }> {
  const local = verifier.safeParse(expected);
  const observed = readiness.safeParse(row);
  if (
    !local.success ||
    !observed.success ||
    !isDeepStrictEqual(local.data, observed.data.binding) ||
    !Number.isSafeInteger(nowMs) ||
    observed.data.observedAtMs > nowMs ||
    observed.data.expiresAtMs <= nowMs
  )
    return err({ code: "VERIFIER_UNAVAILABLE" });
  return ok(local.data.verifier);
}
