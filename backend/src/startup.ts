import { publicRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime";
import { readFile, access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { err, none, ok, some, hashSchema, type Option, type Result } from "@fusion/catalog-contracts";
import { frontendConfig, type FrontendConfig } from "../../packages/fusion-read/src/runtimeConfig";
import { verifyFork } from "../../packages/fusion-read/src/forkProbe";
import { readDeploymentFiles } from "../../packages/fusion-read/src/deploymentFiles";
import { parseBasePin, type BasePin } from "../../packages/fusion-read/src/baseFork";
import { decodeReadDeployments } from "./assets/deployment";
import { loadBackendEnv, type BackendEnv } from "./config/env";

type RoleConfig = BackendEnv | FrontendConfig;

/** An error that no check has a code for, such as a configured path that is a directory. */
export interface UnexpectedError {
  code: "UNEXPECTED";
  cause: unknown;
}

/** Why a process can't start or its runtime can't be verified: the code of the check that failed, or an error
 * without one. */
export type StartError = string | UnexpectedError;

const evidence = z.object({
  receipts: z.array(z.object({ blockNumber: z.int(), blockHash: hashSchema })).optional(),
  block: z.object({ number: z.int(), hash: hashSchema }).optional(),
  instance: hashSchema.optional(),
});

/** The configured catalog index start block; absent means the earliest Clanker deployment. */
export function configuredIndexStart(config: { CATALOG_INDEX_FROM_BLOCK?: number }): Option<number> {
  return config.CATALOG_INDEX_FROM_BLOCK === undefined ? none() : some(config.CATALOG_INDEX_FROM_BLOCK);
}

/** Verify the pin, the deployment files and the fork that the settings name. Health checks repeat this with the
 * pin the process started with, because its readers keep that pin when the file changes. */
export async function verifyRuntime(
  config: RoleConfig,
  started?: BasePin,
): Promise<Result<{ pin: BasePin; raw: object }, StartError>> {
  const backend = "CATALOG_PORT" in config ? config : undefined;
  try {
    const pin = parseBasePin(JSON.parse(await readFile(config.FUSION_BASE_FORK_FILE, "utf8")));
    if (pin.kind === "error") return pin;
    if (backend) {
      // Loaded on the backend path only: the launch ABIs are not part of the frontend's startup.
      const { indexStartBlock } = await import("./catalog/indexer/startBlock.js");
      const start = indexStartBlock(configuredIndexStart(backend), pin.value.blockNumber);
      if (start.kind === "error") return err(start.error.code + " CATALOG_INDEX_FROM_BLOCK");
    }
    const files = await readDeploymentFiles(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
    if (files.kind === "error") return err(files.error.code);
    const raw = files.value;
    const deployments = decodeReadDeployments(raw, started ?? pin.value);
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
      !backend || backend.APP_ENV !== undefined ? constants.R_OK | constants.W_OK : constants.R_OK,
    );
    if (backend) await access(dirname(backend.FUSION_HISTORY_FILE), constants.W_OK);
    const verified = await verifyFork(
      config.RPC_URL,
      config.RPC_REQUEST_TIMEOUT_MS,
      pin.value,
      targets,
      backend?.CLANKER_INDEX_ENABLED === "1",
    );
    if (verified.kind === "error") return verified;
    return ok({ pin: pin.value, raw });
  } catch (error) {
    if (error instanceof SyntaxError) return err("INVALID_CONFIGURATION_JSON");
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "EACCES", "ENOTDIR", "EROFS"].includes(String(error.code))
    )
      return err("CONFIGURATION_PATH_UNAVAILABLE");
    return err({ code: "UNEXPECTED", cause: error });
  }
}

/** The launchers' check of one role's settings and fork before they start its process. */
export async function preflight(role: "backend" | "frontend", env: unknown): Promise<Result<RoleConfig, StartError>> {
  const settings = role === "backend" ? loadBackendEnv(env) : frontendConfig(env);
  if (settings.kind === "error") return err(settings.error.code + " " + settings.error.field);
  const verified = await verifyRuntime(settings.value);
  return verified.kind === "error" ? verified : settings;
}

export async function verifiedRuntime(
  config: BackendEnv,
  started: BasePin,
): Promise<Result<PublicRuntime, StartError>> {
  const result = await verifyRuntime(config, started);
  if (result.kind === "error") return result;
  return publicRuntime(result.value.pin, result.value.raw);
}
