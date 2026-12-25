import { ok } from "@fusion/catalog-contracts";
import { readDeploymentFiles } from "../../../../../packages/fusion-read/src/deploymentFiles";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { parseIndexDeployment, type IndexDeployment } from "../../index/types";
import { validateConfiguration } from "../deploymentConfiguration";
import type { DeploymentConfiguration, DeploymentManifest, Venue } from "../types";

// Legacy consumers use this only as a default. Runtime selection uses the deployment map.
export const selectedVenue: Venue = "clanker";

/**
 * Reads and checks the local app's deployment files. The active file can select an index, a single native venue, or a
 * native bundle. The companion adds an index to a native deployment.
 */
export async function readApplicationConfiguration(
  file: string | undefined,
  companion: string | undefined,
): Promise<DeploymentConfiguration | IndexDeployment> {
  const loaded = await readDeploymentFiles(file, companion);
  if (loaded.kind === "error") throw new Error(loaded.error.message);
  const value = loaded.value;
  if ("issuanceModel" in value) {
    if (value.issuanceModel !== "deposit" && value.issuanceModel !== "clanker-vault")
      throw new Error("Unsupported issuance model.");
    return parseIndexDeployment(value);
  }
  // The legacy validator takes the decoded type but checks the input at runtime.
  return validateConfiguration(value as DeploymentConfiguration | DeploymentManifest);
}

/** The loaded settings. Refused settings throw, and only a refused `RPC_URL` is named to the caller. */
export function serverSettings(settings: FrontendEnvSource = frontendEnv): FrontendEnv {
  const loaded = settings();
  if (loaded.kind === "ok") return loaded.value;
  switch (loaded.error.code) {
    case "RPC_URL_MISSING":
      throw new Error("RPC_URL is not configured on the server.");
    case "RPC_URL_INVALID":
      throw new Error("Unsupported RPC protocol.");
    case "LEGACY_RPC_VARIABLE":
    case "INVALID_SETTING":
      throw new Error("Runtime unavailable");
  }
}

/** The deployment this process serves: from the gateway on a split deployment, from files in the local app. */
export async function loadApplicationConfiguration(
  config: FrontendEnv,
): Promise<DeploymentConfiguration | IndexDeployment> {
  if (config.APP_ENV !== undefined) {
    const { remoteRuntime } = await import("../../catalog/service.js");
    return (await remoteRuntime(() => ok(config))).manifest;
  }
  return readApplicationConfiguration(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
}
export async function loadApplicationDeployment(config: FrontendEnv): Promise<DeploymentManifest | IndexDeployment> {
  const result = await loadApplicationConfiguration(config);
  return "issuanceModel" in result ? result : result.deployments[result.defaultVenue]!;
}

/** The native deployment of a configuration, for the default venue unless one is named. */
export function nativeDeployment(
  configuration: DeploymentConfiguration | IndexDeployment,
  venue?: Venue,
): DeploymentManifest {
  if ("issuanceModel" in configuration)
    throw new Error("Native launch endpoints do not support deposit-driven portfolios.");
  const manifest = configuration.deployments[venue ?? configuration.defaultVenue];
  if (!manifest) throw new Error(`Deployment is not configured for ${venue}.`);
  return manifest;
}
export async function loadDeployment(config: FrontendEnv, venue?: Venue): Promise<DeploymentManifest> {
  return nativeDeployment(await loadApplicationConfiguration(config), venue);
}

/** The local app's own fork. A split deployment has none, because its backend reads the chain. */
export function configuredRpc(config: FrontendEnv): string {
  if (config.APP_ENV !== undefined) throw new Error("RPC_URL is not configured on the server.");
  return config.RPC_URL;
}
