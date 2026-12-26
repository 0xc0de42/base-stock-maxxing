import { readDeploymentFiles, type DeploymentFileError } from "../../../packages/fusion-read/src/deploymentFiles";
import {
  parseIndexDeployment,
  type IndexDeployment,
  type IndexedVaultDeployment,
} from "../../../packages/fusion-read/src/indexDeployment";
import { parseBasePin, type BasePin } from "../../../packages/fusion-read/src/baseFork";
import { z } from "zod";
import { addressSchema, err, hashSchema, ok, some, type Result } from "@fusion/catalog-contracts";
import { ZeroAddress, ZeroHash } from "ethers";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../config/constants";
import type { BackendEnv } from "../config/env";
import { tryDecode } from "../decode";
// addressSchema validates the hexadecimal shape before narrowing the domain type.
const nonzero = addressSchema.refine((value) => value !== ZeroAddress).transform((value) => value as `0x${string}`);

// Preserve the Anvil identity for server-side checks without exposing fixture metadata in /api/config.
export type ForkedVaultDeployment = IndexedVaultDeployment & { instance?: string };
export type DepositDeployment = Exclude<IndexDeployment, IndexedVaultDeployment> | ForkedVaultDeployment;
// Use the same version discrimination, route bindings and history checks as /api/config.
export const depositDeploymentSchema = (forkPin: BasePin) =>
  z
    .looseObject({
      settlementToken: nonzero,
      contracts: z.object({ factory: nonzero, implementation: nonzero, executor: nonzero }),
    })
    .transform((value, ctx): DepositDeployment => {
      const decoded = tryDecode(() => some(parseIndexDeployment(value)));
      if (decoded.kind === "none") {
        ctx.addIssue({ code: "custom", message: "Invalid index deployment." });
        return z.NEVER;
      }
      const parsed = decoded.value;
      if (parsed.executionVersion === 2) {
        // V2 catalog consumers retain the original address spelling and read routes from the vault.
        const { assets: _assets, ...legacy } = parsed;
        return { ...legacy, settlementToken: value.settlementToken, contracts: value.contracts };
      }
      if (parsed.routePolicyVersion !== 1) return parsed;
      if (value.fork !== undefined) {
        const pin = parseBasePin(value.fork);
        if (
          pin.kind === "error" ||
          pin.value.blockNumber !== forkPin.blockNumber ||
          pin.value.blockHash !== forkPin.blockHash
        ) {
          ctx.addIssue({ code: "custom", message: "Deployment fork pin mismatch." });
          return z.NEVER;
        }
      }
      if (value.instance === undefined) return parsed;
      const instance = hashSchema.safeParse(value.instance);
      if (!instance.success || instance.data === ZeroHash) {
        ctx.addIssue({ code: "custom", message: "Invalid deployment fork identity." });
        return z.NEVER;
      }
      return { ...parsed, instance: instance.data.toLowerCase() };
    });
export type DeploymentError = { code: DeploymentFileError["code"] | "DEPLOYMENT_UNSUPPORTED" };
export function decodeDepositDeployment(input: unknown, pin: BasePin): Result<DepositDeployment, DeploymentError> {
  const decoded = depositDeploymentSchema(pin).safeParse(input);
  return decoded.success ? ok(decoded.data) : err({ code: "DEPLOYMENT_INVALID" });
}
export function depositFactories(manifest: DepositDeployment): DepositDeployment[] {
  if (manifest.executionVersion === 2) return [manifest];
  return [manifest, ...(manifest.previousVaultDeployments ?? []), manifest.previousIndexDeployment].filter(
    (entry) => entry !== undefined,
  );
}
/** The same active deployment file used by the web server; no browser-runtime imports. */
export async function loadDepositDeployment(
  files: DeploymentFiles,
  pin: BasePin,
): Promise<Result<DepositDeployment, DeploymentError>> {
  const deployments = await loadReadDeployments(files, pin);
  if (deployments.kind === "error") return deployments;
  const deposit = deployments.value.find((entry) => entry.kind === "deposit");
  return deposit ? ok(deposit.manifest) : err({ code: "DEPLOYMENT_UNSUPPORTED" });
}

const nativeDeploymentSchema = z.object({
  schemaVersion: z.literal(1).optional(),
  venue: z.literal("clanker"),
  chainId: z.union([z.literal(BASE_CHAIN_ID), z.literal(ANVIL_CHAIN_ID)]),
  settlementToken: nonzero.refine((value) => value.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
  executionVersion: z.literal(2).optional(),
  maxSupply: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .refine((value) => BigInt(value) < 2n ** 256n),
  deploymentBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  contracts: z.object({
    factory: nonzero,
    implementation: nonzero,
    executor: nonzero,
    adapter: nonzero,
    guard: nonzero,
    inventory: nonzero,
  }),
  native: z
    .object({ poolManager: nonzero.optional(), manager: nonzero.optional() })
    .catchall(z.string().max(256))
    .refine((value) => !!(value.poolManager ?? value.manager)),
  assets: z
    .array(
      z.object({
        address: nonzero,
        routes: z
          .array(
            z.object({
              currency0: nonzero,
              currency1: nonzero,
              hooks: addressSchema.transform((value) => value as `0x${string}`),
              fee: z.number().int().min(0).max(0xffffff),
              tickSpacing: z.number().int().min(1).max(32767),
            }),
          )
          .max(3)
          .optional(),
        label: z.string().max(256).optional(),
        exactTransferReviewed: z.boolean().optional(),
        assetClass: z.enum(["stock", "crypto"]).optional(),
        issuer: z.string().max(256).optional(),
      }),
    )
    .max(500)
    .optional(),
});
export type NativeDeployment = z.infer<typeof nativeDeploymentSchema>;
export type ReadDeployment =
  | { kind: "deposit"; manifest: DepositDeployment }
  | { kind: "native"; manifest: NativeDeployment; approved: NativeDeployment[] };
function decodeNative(value: unknown): Result<NativeDeployment, DeploymentError> {
  if (!value || typeof value !== "object" || "issuanceModel" in value) return err({ code: "DEPLOYMENT_INVALID" });
  const legacy = z
    .object({
      venue: z.literal("clanker"),
      deploymentBlock: z.number().optional(),
      block: z.object({ number: z.number() }).optional(),
      receipts: z.array(z.object({ contract: z.string(), blockNumber: z.number() })).optional(),
    })
    .safeParse(value);
  const start = legacy.success
    ? (legacy.data.deploymentBlock ??
      legacy.data.receipts?.find((receipt) => receipt.contract === "FusionClankerFactory")?.blockNumber ??
      legacy.data.block?.number)
    : undefined;
  const parsed = nativeDeploymentSchema.safeParse({ ...value, deploymentBlock: start });
  return parsed.success ? ok(parsed.data) : err({ code: "DEPLOYMENT_INVALID" });
}
/** Match the application configuration. A combined deployment is an allowlist of
 * distinct factory scopes. The optional index must never shadow the native factories. */
export function decodeReadDeployments(value: unknown, pin: BasePin): Result<ReadDeployment[], DeploymentError> {
  if (!value || typeof value !== "object") return err({ code: "DEPLOYMENT_INVALID" });
  if ("issuanceModel" in value) {
    const deposit = decodeDepositDeployment(value, pin);
    if (deposit.kind === "error") return deposit;
    return ok(depositFactories(deposit.value).map((manifest) => ({ kind: "deposit", manifest })));
  }
  const index = "indexDeployment" in value ? value.indexDeployment : undefined;
  const native: NativeDeployment[] = [];
  if ("deployments" in value) {
    const bundle = z
      .object({
        schemaVersion: z.literal(2),
        defaultVenue: z.literal("clanker"),
        deployments: z.record(z.string(), z.unknown()),
      })
      .safeParse(value);
    if (!bundle.success || !bundle.data.deployments[bundle.data.defaultVenue])
      return err({ code: "DEPLOYMENT_INVALID" });
    const candidates = Object.entries(bundle.data.deployments);
    if (candidates.length > 8) return err({ code: "DEPLOYMENT_INVALID" });
    candidates.sort(
      ([left], [right]) => Number(right === bundle.data.defaultVenue) - Number(left === bundle.data.defaultVenue),
    );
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
  const entries: ReadDeployment[] = native.map((item) => ({ kind: "native", manifest: item, approved: native }));
  if (index !== undefined) {
    const deposit = decodeDepositDeployment(index, pin);
    if (deposit.kind === "error") return deposit;
    for (const manifest of depositFactories(deposit.value)) entries.push({ kind: "deposit", manifest });
  }
  const factories = new Set(entries.map((entry) => entry.manifest.contracts.factory.toLowerCase()));
  if (
    entries.length > 8 ||
    factories.size !== entries.length ||
    entries.some(
      (entry) =>
        entry.manifest.chainId !== manifest.chainId ||
        entry.manifest.settlementToken.toLowerCase() !== manifest.settlementToken.toLowerCase(),
    )
  ) {
    return err({ code: "DEPLOYMENT_INVALID" });
  }
  return ok(entries);
}

/** The settings that name the deployment file and its optional companion index. */
type DeploymentFiles = Pick<BackendEnv, "FUSION_DEPLOYMENT_FILE" | "FUSION_INDEX_DEPLOYMENT_FILE">;

export async function loadReadDeployments(
  files: DeploymentFiles,
  pin: BasePin,
): Promise<Result<ReadDeployment[], DeploymentError>> {
  const loaded = await readDeploymentFiles(files.FUSION_DEPLOYMENT_FILE, files.FUSION_INDEX_DEPLOYMENT_FILE);
  return loaded.kind === "error" ? err({ code: loaded.error.code }) : decodeReadDeployments(loaded.value, pin);
}
