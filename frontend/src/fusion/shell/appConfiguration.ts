/** What the page starts with: the server's answer from `/api/config`, checked before anything renders from it. */
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment, type IndexDeployment } from "../index/types";
import { validateConfiguration } from "../live/deploymentConfiguration";
import type { DeploymentConfiguration, DeploymentManifest } from "../live/types";
import { errorMessage } from "../live/units";

export type AppConfiguration = { localWalletRpc?: string } & (
  | { kind: "index"; manifest: IndexDeployment }
  | {
      kind: "native";
      /** The deployment of the default launchpad, which is also one of `deployments`. */
      manifest: DeploymentManifest;
      deployments: DeploymentConfiguration["deployments"];
      indexDeployment?: IndexDeployment;
    }
);
/** The messages are for the log. A visitor reads the same text for each of them. */
export interface AppConfigurationError {
  code: "CONFIG_UNAVAILABLE" | "NOT_CONFIGURED" | "INVALID_DEPLOYMENT";
  message: string;
}
type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const notConfigured = (message: unknown) =>
  err({
    code: "NOT_CONFIGURED" as const,
    message: typeof message === "string" && message ? message : "Deployment configuration is missing.",
  });
const invalidDeployment = (message: string) => err({ code: "INVALID_DEPLOYMENT" as const, message });

function nativeConfiguration(answer: Fields, manifest: Fields): DeploymentConfiguration {
  const bundle = {
    schemaVersion: 2,
    defaultVenue: answer.defaultVenue ?? manifest.venue,
    deployments: answer.deployments ?? { [String(manifest.venue)]: manifest },
    indexDeployment: answer.indexDeployment,
  };
  // The validator takes the decoded type but checks the input at runtime.
  return validateConfiguration(bundle as DeploymentConfiguration);
}

export function readAppConfiguration(answer: unknown): Result<AppConfiguration, AppConfigurationError> {
  if (!isObject(answer)) return notConfigured(undefined);
  const { configured, manifest, localWalletRpc } = answer;
  if (!configured || !manifest) return notConfigured(answer.message);
  if (!isObject(manifest)) return invalidDeployment("Invalid deployment configuration.");
  if (localWalletRpc !== undefined && typeof localWalletRpc !== "string")
    return invalidDeployment("The local wallet RPC must be text.");
  try {
    if (manifest.issuanceModel === "deposit" || manifest.issuanceModel === "clanker-vault")
      return ok({ kind: "index", manifest: parseIndexDeployment(manifest), localWalletRpc });
    const { defaultVenue, deployments, indexDeployment } = nativeConfiguration(answer, manifest);
    const selected = deployments[defaultVenue];
    if (!selected) return invalidDeployment("The default launchpad is not configured.");
    return ok({ kind: "native", manifest: selected, deployments, indexDeployment, localWalletRpc });
  } catch (error) {
    return invalidDeployment(errorMessage(error));
  }
}
