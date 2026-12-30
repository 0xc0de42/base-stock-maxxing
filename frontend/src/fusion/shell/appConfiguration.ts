/** What the page starts with: the server's answer from `/api/config`, checked before anything renders from it. */
import { assertNever, err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { LIVE_CHAIN_ONLY, servesChain } from "../../config/liveChain";
import { isLiveBuild } from "../../config/publicEnv";
import { APP_CONFIGURATION_MAX_BYTES, APP_CONFIGURATION_TIMEOUT_MS } from "../../config/constants";
import { parseIndexDeployment, type IndexDeployment } from "../index/types";
import { errorMessage } from "../live/units";

export interface AppConfiguration {
  manifest: IndexDeployment;
  localWalletRpc?: string;
}
/** The messages are for the log. A visitor reads the same text for each of them. */
interface AppConfigurationError {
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
    const deployment = parseIndexDeployment(manifest);
    if (!servesChain(deployment.chainId)) return invalidDeployment(LIVE_CHAIN_ONLY);
    // A live page never offers to add a local network to the wallet.
    return ok({ manifest: deployment, localWalletRpc: isLiveBuild() ? undefined : localWalletRpc });
  } catch (error) {
    return invalidDeployment(errorMessage(error));
  }
}

function unavailableReason(error: HttpError): string {
  switch (error.code) {
    case "NETWORK":
    case "INVALID_BODY":
      return errorMessage(error.cause);
    case "TIMEOUT":
      return "The deployment configuration took too long to load.";
    case "BODY_TOO_LARGE":
      return "The deployment configuration is too large.";
    case "CANCELLED":
    case "STATUS":
      return "Unable to load deployment configuration.";
    default:
      return assertNever(error);
  }
}

/** Asks the app's own server for the deployment to show. */
export async function loadAppConfiguration(
  signal: AbortSignal,
): Promise<Result<AppConfiguration, AppConfigurationError>> {
  const answer = await createHttpClient({ fetcher: fetch }).read(
    {
      url: "/api/config",
      timeoutMs: APP_CONFIGURATION_TIMEOUT_MS,
      maxBytes: APP_CONFIGURATION_MAX_BYTES,
      signal,
      cache: "no-store",
    },
    z.unknown(),
  );
  return answer.kind === "ok"
    ? readAppConfiguration(answer.value)
    : err({ code: "CONFIG_UNAVAILABLE", message: unavailableReason(answer.error) });
}
