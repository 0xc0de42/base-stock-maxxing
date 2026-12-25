/** What the page starts with: the server's answer from `/api/config`, checked before anything renders from it. */
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment, type IndexDeployment } from "../index/types";
import { errorMessage } from "../live/units";

export interface AppConfiguration {
  manifest: IndexDeployment;
  localWalletRpc?: string;
}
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

export function readAppConfiguration(answer: unknown): Result<AppConfiguration, AppConfigurationError> {
  if (!isObject(answer)) return notConfigured(undefined);
  const { configured, manifest, localWalletRpc } = answer;
  if (!configured || !manifest) return notConfigured(answer.message);
  if (!isObject(manifest)) return invalidDeployment("Invalid deployment configuration.");
  if (localWalletRpc !== undefined && typeof localWalletRpc !== "string")
    return invalidDeployment("The local wallet RPC must be text.");
  try {
    return ok({ manifest: parseIndexDeployment(manifest), localWalletRpc });
  } catch (error) {
    return invalidDeployment(errorMessage(error));
  }
}
