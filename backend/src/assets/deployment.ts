import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { addressSchema, err, ok, type Result } from "@fusion/catalog-contracts";
// addressSchema validates the hexadecimal shape before narrowing the domain type.
const nonzero = addressSchema.refine(value => BigInt(value) !== 0n).transform(value => value as `0x${string}`);
export const depositDeploymentSchema = z.object({ schemaVersion: z.literal(1), issuanceModel: z.literal("deposit"), executionVersion: z.literal(2),
  chainId: z.union([z.literal(8453), z.literal(31337)]), settlementToken: nonzero.refine(value => value.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
  deploymentBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), contracts: z.object({ factory: nonzero, implementation: nonzero, executor: nonzero }) });
export type DepositDeployment = z.infer<typeof depositDeploymentSchema>;
export type DeploymentError = { code: "DEPLOYMENT_UNAVAILABLE" | "DEPLOYMENT_INVALID" | "DEPLOYMENT_UNSUPPORTED" };
export function decodeDepositDeployment(input: unknown): Result<DepositDeployment, DeploymentError> {
  const decoded = depositDeploymentSchema.safeParse(input);
  return decoded.success ? ok(decoded.data) : err({ code: "DEPLOYMENT_INVALID" });
}
/** The same active deployment file used by the web server; no browser-runtime imports. */
export async function loadDepositDeployment(env: NodeJS.ProcessEnv = process.env): Promise<Result<DepositDeployment, DeploymentError>> {
  const file = env.FUSION_DEPLOYMENT_FILE ?? path.resolve("frontend/config/deployment.json");
  if (!path.isAbsolute(file)) return err({ code: "DEPLOYMENT_INVALID" });
  let value: unknown;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { return err({ code: "DEPLOYMENT_UNAVAILABLE" }); }
  if (typeof value !== "object" || value === null) return err({ code: "DEPLOYMENT_INVALID" });
  if ("issuanceModel" in value) return decodeDepositDeployment(value);
  if ("indexDeployment" in value) return decodeDepositDeployment(value.indexDeployment);
  try { value = JSON.parse(await readFile(path.join(path.dirname(file), "index-deployment.json"), "utf8")); }
  catch { return err({ code: "DEPLOYMENT_UNSUPPORTED" }); }
  return decodeDepositDeployment(value);
}

/** Native reads retain legacy Bankr positions; this schema grants no launch capability. */
export const nativeDeploymentSchema = z.object({
  schemaVersion: z.literal(1).optional(), venue: z.enum(["clanker", "bankr"]),
  chainId: z.union([z.literal(8453), z.literal(31337)]),
  settlementToken: nonzero.refine(value => value.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
  executionVersion: z.literal(2).optional(), maxSupply: z.string().regex(/^[1-9][0-9]*$/).refine(value => BigInt(value) < 2n ** 256n),
  deploymentBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  contracts: z.object({ factory: nonzero, implementation: nonzero, executor: nonzero, adapter: nonzero, guard: nonzero, inventory: nonzero }),
  native: z.object({ poolManager: nonzero.optional(), manager: nonzero.optional() }).catchall(z.string().max(256)).refine(value => !!(value.poolManager ?? value.manager)),
  assets: z.array(z.object({ address: nonzero, routes: z.array(z.object({ currency0: nonzero, currency1: nonzero,
    hooks: addressSchema.transform(value => value as `0x${string}`), fee: z.number().int().min(0).max(0xffffff), tickSpacing: z.number().int().min(1).max(32767) })).max(3).optional(),
    label: z.string().max(256).optional(), exactTransferReviewed: z.boolean().optional(), assetClass: z.enum(["stock", "crypto"]).optional(), issuer: z.string().max(256).optional() })).max(500).optional(),
});
export type NativeDeployment = z.infer<typeof nativeDeploymentSchema>;
export type ReadDeployment = { kind: "deposit"; manifest: DepositDeployment } | { kind: "native"; manifest: NativeDeployment; approved: NativeDeployment[] };
export function decodeReadDeployment(value: unknown): Result<ReadDeployment, DeploymentError> {
  if (typeof value !== "object" || value === null) return err({ code: "DEPLOYMENT_INVALID" });
  if ("issuanceModel" in value) {
    const deposit = decodeDepositDeployment(value);
    return deposit.kind === "ok" ? ok({ kind: "deposit", manifest: deposit.value }) : deposit;
  }
  if ("indexDeployment" in value && value.indexDeployment != null) return decodeReadDeployment(value.indexDeployment);
  if ("deployments" in value) {
    const bundle = z.object({ defaultVenue: z.enum(["clanker", "bankr"]), deployments: z.record(z.string(), z.unknown()) }).safeParse(value);
    if (!bundle.success || Object.keys(bundle.data.deployments).length > 8) return err({ code: "DEPLOYMENT_INVALID" });
    const selected = decodeReadDeployment(bundle.data.deployments[bundle.data.defaultVenue]);
    if (selected.kind === "error" || selected.value.kind !== "native") return selected;
    const approved: NativeDeployment[] = [];
    for (const candidate of Object.values(bundle.data.deployments)) {
      const decoded = decodeReadDeployment(candidate);
      if (decoded.kind === "error" || decoded.value.kind !== "native") return err({ code: "DEPLOYMENT_INVALID" });
      approved.push(decoded.value.manifest);
    }
    return ok({ ...selected.value, approved });
  }
  const legacy = z.object({ venue: z.enum(["clanker", "bankr"]), deploymentBlock: z.number().optional(), block: z.object({ number: z.number() }).optional(),
    receipts: z.array(z.object({ contract: z.string(), blockNumber: z.number() })).optional() }).safeParse(value);
  const start = legacy.success ? legacy.data.deploymentBlock ?? legacy.data.receipts?.find(receipt => receipt.contract === (legacy.data.venue === "bankr" ? "FusionBankrFactory" : "FusionClankerFactory"))?.blockNumber ?? legacy.data.block?.number : undefined;
  const parsed = nativeDeploymentSchema.safeParse({ ...value, deploymentBlock: start });
  return parsed.success ? ok({ kind: "native", manifest: parsed.data, approved: [] }) : err({ code: "DEPLOYMENT_INVALID" });
}
export async function loadReadDeployment(env: NodeJS.ProcessEnv = process.env): Promise<Result<ReadDeployment, DeploymentError>> {
  const file = env.FUSION_DEPLOYMENT_FILE ?? path.resolve("frontend/config/deployment.json");
  if (!path.isAbsolute(file)) return err({ code: "DEPLOYMENT_INVALID" });
  try { return decodeReadDeployment(JSON.parse(await readFile(file, "utf8"))); }
  catch { return err({ code: "DEPLOYMENT_UNAVAILABLE" }); }
}
