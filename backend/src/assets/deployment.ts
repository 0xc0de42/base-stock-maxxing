import { readDeploymentFiles, type DeploymentFileError } from "../../../packages/fusion-read/src/deploymentFiles";
import path from "node:path";
import { z } from "zod";
import { addressSchema, err, ok, type Result } from "@fusion/catalog-contracts";
// addressSchema validates the hexadecimal shape before narrowing the domain type.
const nonzero = addressSchema.refine(value => BigInt(value) !== 0n).transform(value => value as `0x${string}`);
const indexDeploymentBase = z.object({ schemaVersion: z.literal(1),
  settlementToken: nonzero.refine(value => value.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
  deploymentBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), contracts: z.object({ factory: nonzero, implementation: nonzero, executor: nonzero }) });
const previousIndexSchema = indexDeploymentBase.extend({ issuanceModel: z.literal("deposit"), executionVersion: z.literal(2), chainId: z.union([z.literal(8453), z.literal(31337)]) });
const vaultSchema = indexDeploymentBase.extend({ issuanceModel: z.literal("clanker-vault"), executionVersion: z.literal(5),
  chainId: z.literal(31337), routePolicyVersion: z.literal(1).optional(), preview: nonzero.optional(), assets: z.array(z.object({ address: nonzero })).max(100).optional() });
const historicalVault = vaultSchema.extend({
  previousIndexDeployment: z.never().optional(), previousVaultDeployment: z.never().optional(),
  previousVaultDeployments: z.never().optional(),
});
export const depositDeploymentSchema = z.discriminatedUnion("issuanceModel", [previousIndexSchema,
  vaultSchema.extend({ previousIndexDeployment: previousIndexSchema.optional(),
    previousVaultDeployment: historicalVault.optional(), previousVaultDeployments: z.array(historicalVault).max(6).optional() }),
]).refine(manifest => {
  if (manifest.executionVersion !== 5) return true;
  if (manifest.previousVaultDeployment && manifest.previousVaultDeployments) return false;
  const entries = [manifest, manifest.previousIndexDeployment, manifest.previousVaultDeployment,
    ...manifest.previousVaultDeployments ?? []].filter(item => item !== undefined);
  return entries.every(item => item.chainId === manifest.chainId)
    && new Set(entries.map(item => item.contracts.factory.toLowerCase())).size === entries.length;
}).transform(manifest => {
  if (manifest.executionVersion !== 5) return manifest;
  const { previousVaultDeployment, ...current } = manifest;
  return previousVaultDeployment ? { ...current, previousVaultDeployments: [previousVaultDeployment] } : current;
});
export type DepositDeployment = z.infer<typeof depositDeploymentSchema>;
export type DeploymentError = { code: DeploymentFileError["code"] | "DEPLOYMENT_UNSUPPORTED" };
export function decodeDepositDeployment(input: unknown): Result<DepositDeployment, DeploymentError> {
  const decoded = depositDeploymentSchema.safeParse(input);
  return decoded.success ? ok(decoded.data) : err({ code: "DEPLOYMENT_INVALID" });
}
/** The same active deployment file used by the web server; no browser-runtime imports. */
export async function loadDepositDeployment(env: NodeJS.ProcessEnv = process.env): Promise<Result<DepositDeployment, DeploymentError>> {
  const deployments = await loadReadDeployments(env);
  if (deployments.kind === "error") return deployments;
  const deposit = deployments.value.find(entry => entry.kind === "deposit");
  return deposit ? ok(deposit.manifest) : err({ code: "DEPLOYMENT_UNSUPPORTED" });
}

export const nativeDeploymentSchema = z.object({
  schemaVersion: z.literal(1).optional(), venue: z.literal("clanker"),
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
function decodeNative(value: unknown): Result<NativeDeployment, DeploymentError> {
  if (!value || typeof value !== "object" || "issuanceModel" in value) return err({ code: "DEPLOYMENT_INVALID" });
  const legacy = z.object({ venue: z.literal("clanker"), deploymentBlock: z.number().optional(), block: z.object({ number: z.number() }).optional(),
    receipts: z.array(z.object({ contract: z.string(), blockNumber: z.number() })).optional() }).safeParse(value);
  const start = legacy.success ? legacy.data.deploymentBlock ?? legacy.data.receipts?.find(receipt => receipt.contract === "FusionClankerFactory")?.blockNumber ?? legacy.data.block?.number : undefined;
  const parsed = nativeDeploymentSchema.safeParse({ ...value, deploymentBlock: start });
  return parsed.success ? ok(parsed.data) : err({ code: "DEPLOYMENT_INVALID" });
}
/** Match the application configuration. A combined deployment is an allowlist of
 * distinct factory scopes. The optional index must never shadow the native factories. */
export function decodeReadDeployments(value: unknown): Result<ReadDeployment[], DeploymentError> {
  if (!value || typeof value !== "object") return err({ code: "DEPLOYMENT_INVALID" });
  if ("issuanceModel" in value) {
    const deposit = decodeDepositDeployment(value);
    if (deposit.kind === "error") return deposit;
    const entries: ReadDeployment[] = [{ kind: "deposit", manifest: deposit.value }];
    if (deposit.value.executionVersion === 5) {
      for (const manifest of deposit.value.previousVaultDeployments ?? []) entries.push({ kind: "deposit", manifest });
    }
    if (deposit.value.executionVersion === 5 && deposit.value.previousIndexDeployment)
      entries.push({ kind: "deposit", manifest: deposit.value.previousIndexDeployment });
    return ok(entries);
  }
  const index = "indexDeployment" in value ? value.indexDeployment : undefined;
  const native: NativeDeployment[] = [];
  if ("deployments" in value) {
    const bundle = z.object({ schemaVersion: z.literal(2), defaultVenue: z.literal("clanker"),
      deployments: z.record(z.string(), z.unknown()) }).safeParse(value);
    if (!bundle.success || !bundle.data.deployments[bundle.data.defaultVenue]) return err({ code: "DEPLOYMENT_INVALID" });
    const candidates = Object.entries(bundle.data.deployments);
    if (candidates.length > 8) return err({ code: "DEPLOYMENT_INVALID" });
    candidates.sort(([left], [right]) => Number(right === bundle.data.defaultVenue) - Number(left === bundle.data.defaultVenue));
    for (const [venue, candidate] of candidates) {
      const decoded = decodeNative(candidate);
      if (decoded.kind === "error" || decoded.value.venue !== venue) return err({ code: "DEPLOYMENT_INVALID" });
      native.push(decoded.value);
    }
  } else {
    const decoded = decodeNative(value);
    if (decoded.kind === "error") return decoded;
    native.push(decoded.value);
  }
  const manifest = native[0];
  if (!manifest) return err({ code: "DEPLOYMENT_INVALID" });
  const entries: ReadDeployment[] = native.map(item => ({ kind: "native", manifest: item, approved: native }));
  if (index != null) {
    const deposit = decodeDepositDeployment(index);
    if (deposit.kind === "error") return deposit;
    entries.push({ kind: "deposit", manifest: deposit.value });
  }
  const factories = new Set(entries.map(entry => entry.manifest.contracts.factory.toLowerCase()));
  if (entries.length > 8 || factories.size !== entries.length || entries.some(entry => entry.manifest.chainId !== manifest.chainId ||
      entry.manifest.settlementToken.toLowerCase() !== manifest.settlementToken.toLowerCase())) {
    return err({ code: "DEPLOYMENT_INVALID" });
  }
  return ok(entries);
}

export async function loadReadDeployments(env: NodeJS.ProcessEnv = process.env): Promise<Result<ReadDeployment[], DeploymentError>> {
  const loaded = await readDeploymentFiles(env.FUSION_DEPLOYMENT_FILE, path.resolve("frontend/config"));
  return loaded.kind === "error" ? err({ code: loaded.error.code }) : decodeReadDeployments(loaded.value);
}
