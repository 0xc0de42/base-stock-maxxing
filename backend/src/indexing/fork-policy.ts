import { isDeepStrictEqual } from "node:util";
import { addressSchema, err, hashSchema, ok, timestampSchema, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { indexIdentifier } from "../../../packages/catalog-contracts/src/index-connections.js";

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

const hash = hashSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
const address = addressSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
const fork = z.strictObject({
  profile: z.enum(["demo", "dev", "stage"]),
  chainId: z.literal(31337),
  scopeId: indexIdentifier,
  generationId: indexIdentifier,
  runtimeGeneration: z.string().regex(/^[0-9a-f]{64}$/),
  pinNumber: z.int().positive(),
  pinHash: hash,
  instanceId: hash,
  deploymentHash: hash,
  factory: address,
  executor: address,
  headHash: hash,
});

export type ForkProfile = z.output<typeof fork>;

export function parseForkProfile(input: unknown): Result<ForkProfile, { code: "INVALID_FORK_PROFILE" }> {
  const parsed = fork.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_FORK_PROFILE" });
}

export function allowsApprovalEvidence(expected: ForkProfile, current: unknown): boolean {
  const parsed = parseForkProfile(current);
  return expected.profile === "stage" && parsed.kind === "ok" && isDeepStrictEqual(expected, parsed.value);
}

const verifier = z.strictObject({
  fork,
  implementation: z.literal("LocalClankerVaultExecution"),
  policy: z.literal(1),
  verifier: address,
});

const readiness = z.strictObject({
  binding: verifier,
  observedAtMs: timestampSchema,
  expiresAtMs: timestampSchema,
});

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
