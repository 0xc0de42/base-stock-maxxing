import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { depositFactories } from "../../backend/src/assets/deployment.js";
import { indexIdentifier } from "../../packages/catalog-contracts/src/index-connections.js";
import { decodeRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { parseReaderManifest, type Manifest } from "../../packages/indexer/reader/manifest.js";
import { activeExecutor, jsonSetting } from "../../packages/indexer/src/sources.js";

export const bindingDirectory = "/run/fusion/index";
export const privateQueue = "http://127.0.0.1:8545";
export const scope = z.object({
  APP_ENV: z.enum(["demo", "dev", "stage"]),
  CHAIN_SCOPE_ID: indexIdentifier,
  INDEX_GENERATION_ID: indexIdentifier,
  EXPECTED_CHAIN_ID: z.literal("31337").default("31337"),
});
export type Scope = z.output<typeof scope>;

const envelope = z.strictObject({
  version: z.literal(1),
  scopeId: indexIdentifier,
  generationId: indexIdentifier,
  runtime: z.unknown(),
  manifest: z.unknown(),
});
export interface Binding {
  version: 1;
  scopeId: string;
  generationId: string;
  runtime: PublicRuntime;
  manifest: Exclude<Manifest, { profile: "fixture" }>;
}
export type BindingError = { code: "INVALID_BINDING" | "BINDING_UNAVAILABLE" };
export type Approved = { binding: Binding; manifestHash: string };
const invalid = err({ code: "INVALID_BINDING" } as const);

// Reconcile both projections on every launch. Only the private reader manifest
// contains code hashes, creation anchors and Anvil instance identity.
export function decodeBinding(raw: string, expected: Scope): Result<Approved, BindingError> {
  const input = jsonSetting.pipe(envelope).safeParse(raw);
  if (!input.success || Buffer.byteLength(raw) > 1_048_576) return invalid;
  const { scopeId, generationId } = input.data;
  if (scopeId !== expected.CHAIN_SCOPE_ID || generationId !== expected.INDEX_GENERATION_ID) return invalid;
  const decoded = decodeRuntime(input.data.runtime);
  const approval = parseReaderManifest(input.data.manifest);
  if (decoded.kind === "error" || approval.kind === "error") return invalid;
  const runtime = decoded.value;
  const { manifest, manifestHash } = approval.value;
  const active = runtime.manifest;
  if (
    manifest.profile !== expected.APP_ENV ||
    active.executionVersion !== 5 ||
    active.routePolicyVersion === undefined ||
    manifest.runtimeGeneration !== runtime.generation ||
    manifest.pin.blockNumber !== runtime.pin.blockNumber ||
    manifest.pin.blockHash !== runtime.pin.blockHash ||
    manifest.preview?.address !== active.preview.toLowerCase() ||
    new Set([...Object.values(active.contracts), active.preview, active.settlementToken]).size !== 5
  )
    return invalid;
  const deposits = manifest.sources.filter((source) => source.issuanceModel !== "native");
  const factories = depositFactories(active);
  if (deposits.length !== factories.length) return invalid;
  for (const [index, factory] of factories.entries()) {
    const source = deposits[index];
    if (
      factory.chainId !== source.chainId ||
      factory.issuanceModel !== source.issuanceModel ||
      factory.settlementToken.toLowerCase() !== source.settlementToken ||
      factory.contracts.factory.toLowerCase() !== source.contracts.factory ||
      factory.contracts.executor.toLowerCase() !== source.contracts.executor ||
      factory.contracts.implementation.toLowerCase() !== source.contracts.implementation ||
      factory.deploymentBlock > source.deploymentBlock ||
      (factory.executionVersion === 5 &&
        (source.issuanceModel !== "clanker-vault" ||
          factory.deploymentBlock !== source.deploymentBlock ||
          factory.routePolicyVersion !== source.routePolicyVersion))
    )
      return invalid;
  }
  const executor = activeExecutor(manifest.sources);
  if (!executor || executor.deploymentBlock <= manifest.pin.blockNumber) return invalid;
  const binding: Binding = { version: 1, scopeId, generationId, runtime, manifest };
  // decodeRuntime deliberately strips unrecognized metadata. Reject it here so
  // an accidentally mounted raw manifest cannot become a service input.
  const clean: unknown = JSON.parse(JSON.stringify(binding));
  if (!isDeepStrictEqual(clean, input.data)) return invalid;
  return ok({ binding, manifestHash });
}

export async function readBinding(directory: string, expected: Scope): Promise<Result<Approved, BindingError>> {
  try {
    const file = await open(
      join(directory, "binding.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1_048_576 || (stat.mode & 0o037) !== 0) return invalid;
      return decodeBinding(await file.readFile("utf8"), expected);
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "BINDING_UNAVAILABLE" });
    throw cause;
  }
}
