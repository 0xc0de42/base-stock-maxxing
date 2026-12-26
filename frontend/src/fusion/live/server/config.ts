import { err, ok, type Result } from "@fusion/catalog-contracts";
import { readDeploymentFiles, type DeploymentFileError } from "../../../../../packages/fusion-read/src/deploymentFiles";
import type { ConfigError } from "../../../../../packages/fusion-read/src/runtimeConfig";
import type { HttpError } from "../../../../../packages/http/src/client";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { remoteRuntime } from "../../catalog/service";
import { parseIndexDeployment, type IndexDeployment } from "../../index/types";
import type { RouteFailure } from "./failure";

/** Why this process has no deployment to serve. `/api/config` answers with the text. */
export type ConfigurationFailure = RouteFailure<
  ConfigError["code"] | DeploymentFileError["code"] | "DEPLOYMENT_UNSUPPORTED" | "RUNTIME_UNAVAILABLE"
>;

/** Reads and checks the local app's deployment files. */
export async function readApplicationConfiguration(
  file: string | undefined,
  companion: string | undefined,
): Promise<Result<IndexDeployment, ConfigurationFailure>> {
  const loaded = await readDeploymentFiles(file, companion);
  if (loaded.kind === "error") return loaded;
  const value = loaded.value;
  if (!("issuanceModel" in value))
    return err({
      code: "DEPLOYMENT_UNSUPPORTED",
      message: "Native deployments are no longer supported. Configure an index deployment.",
    });
  if (value.issuanceModel !== "deposit" && value.issuanceModel !== "clanker-vault")
    return err({ code: "DEPLOYMENT_UNSUPPORTED", message: "Unsupported issuance model." });
  try {
    return ok(parseIndexDeployment(value));
  } catch (cause) {
    return err({ code: "DEPLOYMENT_INVALID", cause });
  }
}

/** The loaded settings. Only a refused `RPC_URL` is named in the message. */
export function serverSettings(settings: FrontendEnvSource = frontendEnv): Result<FrontendEnv, ConfigurationFailure> {
  const loaded = settings();
  if (loaded.kind === "ok") return loaded;
  const { code } = loaded.error;
  switch (code) {
    case "RPC_URL_MISSING":
      return err({ code, message: "RPC_URL is not configured on the server." });
    case "RPC_URL_INVALID":
      return err({ code, message: "Unsupported RPC protocol." });
    case "LEGACY_RPC_VARIABLE":
    case "INVALID_SETTING":
      return err({ code, message: "Runtime unavailable" });
  }
}

/** Why the gateway's runtime can't be read. */
function runtimeFailure(error: HttpError): ConfigurationFailure {
  const code = "RUNTIME_UNAVAILABLE";
  switch (error.code) {
    case "NETWORK":
    case "INVALID_BODY":
      return { code, cause: error.cause };
    case "TIMEOUT":
      return { code, message: "The operation was aborted due to timeout" };
    case "BODY_TOO_LARGE":
      return { code, message: "Body limit exceeded" };
    case "STATUS":
    case "CANCELLED":
      return { code, message: "Runtime unavailable" };
  }
}

/** The deployment this process serves: from the gateway on a split deployment, from files in the local app. */
export async function loadApplicationConfiguration(
  config: FrontendEnv,
): Promise<Result<IndexDeployment, ConfigurationFailure>> {
  if (config.APP_ENV === undefined)
    return readApplicationConfiguration(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
  const runtime = await remoteRuntime(() => ok(config));
  return runtime.kind === "ok" ? ok(runtime.value.manifest) : err(runtimeFailure(runtime.error));
}
