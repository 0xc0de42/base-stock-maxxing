import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime";
import { readFile, access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { err, none, ok, some, hashSchema, type Option, type Result } from "@fusion/catalog-contracts";
import { runtimeConfig, type RuntimeConfig } from "../../packages/fusion-read/src/runtimeConfig";
import { verifyFork } from "../../packages/fusion-read/src/forkProbe";
import { readDeploymentFiles } from "../../packages/fusion-read/src/deploymentFiles";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";

const evidence = z.object({
  receipts: z.array(z.object({ blockNumber: z.int(), blockHash: hashSchema })).optional(),
  block: z.object({ number: z.int(), hash: hashSchema }).optional(),
  instance: hashSchema.optional(),
});

/** The configured catalog index start block; absent means the earliest Clanker deployment. */
export function configuredIndexStart(config: { CATALOG_INDEX_FROM_BLOCK?: number }): Option<number> {
  return config.CATALOG_INDEX_FROM_BLOCK === undefined ? none() : some(config.CATALOG_INDEX_FROM_BLOCK);
}

async function inspectRuntime(role: "backend" | "frontend", env: NodeJS.ProcessEnv) {
  const settings = runtimeConfig(role, env);
  if (settings.kind === "error") return err(settings.error.code + " " + settings.error.field);
  const config = settings.value;
  try {
    const pin = parseBasePin(JSON.parse(await readFile(config.FUSION_BASE_FORK_FILE, "utf8")));
    if (pin.kind === "error") return pin;
    if ("CATALOG_PORT" in config) {
      // Loaded on the backend path only: the launch ABIs are not part of the frontend's startup.
      const { indexStartBlock } = await import("./catalog/indexer/startBlock.js");
      const start = indexStartBlock(configuredIndexStart(config), pin.value.blockNumber);
      if (start.kind === "error") return err(start.error.code + " CATALOG_INDEX_FROM_BLOCK");
    }
    const files = await readDeploymentFiles(config.FUSION_DEPLOYMENT_FILE, env.FUSION_INDEX_DEPLOYMENT_FILE);
    if (files.kind === "error") return err(files.error.code);
    const raw = files.value;
    // Readers capture the verified pin at module initialization.
    const { decodeReadDeployments } = await import("./assets/deployment.js");
    const deployments = decodeReadDeployments(raw);
    if (deployments.kind === "error") return err(deployments.error.code);
    const saved = evidence.safeParse(raw);
    if (!saved.success) return err("DEPLOYMENT_INVALID");
    const targets = deployments.value.map(({ manifest }) => {
      const receipt = saved.data.receipts?.find((r) => r.blockNumber === manifest.deploymentBlock);
      const deploymentHash =
        receipt?.blockHash ??
        (saved.data.block?.number === manifest.deploymentBlock ? saved.data.block.hash : undefined);
      return { ...manifest, deploymentHash, instance: saved.data.instance };
    });
    await access(
      config.FUSION_IDENTITY_DIRECTORY,
      role === "frontend" || env.APP_ENV !== undefined ? constants.R_OK | constants.W_OK : constants.R_OK,
    );
    if ("FUSION_HISTORY_FILE" in config) await access(dirname(config.FUSION_HISTORY_FILE), constants.W_OK);
    const verified = await verifyFork(
      config.RPC_URL,
      config.RPC_REQUEST_TIMEOUT_MS,
      pin.value,
      targets,
      "CLANKER_INDEX_ENABLED" in config && config.CLANKER_INDEX_ENABLED === "1",
    );
    if (verified.kind === "error") return verified;
    return ok({ config, pin: pin.value, raw });
  } catch (error) {
    if (error instanceof SyntaxError) return err("INVALID_CONFIGURATION_JSON");
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "EACCES", "ENOTDIR", "EROFS"].includes(String(error.code))
    )
      return err("CONFIGURATION_PATH_UNAVAILABLE");
    throw error;
  }
}

export async function preflight(
  role: "backend" | "frontend",
  env: NodeJS.ProcessEnv,
): Promise<Result<RuntimeConfig, string>> {
  const result = await inspectRuntime(role, env);
  return result.kind === "error" ? result : ok(result.value.config);
}

export async function verifiedRuntime(env: NodeJS.ProcessEnv) {
  const result = await inspectRuntime("backend", env);
  if (result.kind === "error") return result;
  return publicRuntime(result.value.pin, result.value.raw);
}
