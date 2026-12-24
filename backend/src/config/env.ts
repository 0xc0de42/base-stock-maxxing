import { z } from "zod";
import { err, type Result } from "@fusion/catalog-contracts";
import {
  fileSetting,
  flagSetting,
  hostSetting,
  integerSetting,
  invalidSetting,
  parseRoleSettings,
  portSetting,
  sharedSettings,
  type ConfigError,
} from "../../../packages/fusion-read/src/runtimeConfig";
import { devSettings, parseSplitSettings, stageSettings } from "../../../packages/fusion-read/src/splitConfig";

export type { ConfigError };

/** Set by the split deployments only. */
const deployment = z.enum(["dev", "stage"]).optional();
const backend = sharedSettings
  .extend({
    APP_ENV: deployment,
    CATALOG_HOST: hostSetting,
    RPC_BATCH_MAX_COUNT: integerSetting(1, 1000),
    RPC_BATCH_STALL_MS: integerSetting(0, 120000),
    ROUTE_POLL_INTERVAL_MS: integerSetting(1, 120000),
    CATALOG_SHUTDOWN_TIMEOUT_MS: integerSetting(1, 120000),
    CATALOG_PORT: portSetting,
    FUSION_VALUATION_INTERVAL_MS: integerSetting(15000, 120000),
    FUSION_HISTORY_FILE: fileSetting,
    FUSION_LOCAL_ROUTE_REGISTRATION: flagSetting,
    CLANKER_INDEX_ENABLED: flagSetting,
    // Optional lower bound of launch indexing. Startup checks it against the deployments and the pin.
    CATALOG_INDEX_FROM_BLOCK: integerSetting(0, Number.MAX_SAFE_INTEGER).optional(),
    CLANKER_INDEX_FILE: fileSetting.optional(),
  })
  // Indexing needs its file. Without indexing, neither the file nor route registration may be set.
  .refine(
    (config) =>
      config.CLANKER_INDEX_ENABLED === "1"
        ? config.CLANKER_INDEX_FILE !== undefined
        : config.CLANKER_INDEX_FILE === undefined && config.FUSION_LOCAL_ROUTE_REGISTRATION === "0",
    { path: ["CLANKER_INDEX_FILE"] },
  );
export type BackendEnv = z.infer<typeof backend>;
/** What a hand-written JSON-RPC request to the local fork needs. */
export type RpcRequestSettings = Pick<BackendEnv, "RPC_URL" | "RPC_REQUEST_TIMEOUT_MS">;

/** A split deployment keeps the catalog on loopback and ties the identity origin to its environment. */
const splitBackend = z
  .looseObject({ APP_ENV: deployment, CATALOG_HOST: z.unknown(), FUSION_IDENTITY_ORIGIN: z.unknown() })
  .refine((settings) => settings.APP_ENV === undefined || settings.CATALOG_HOST === "127.0.0.1", {
    path: ["CATALOG_HOST"],
  })
  .refine(
    (settings) => {
      if (settings.APP_ENV === undefined) return true;
      const origin = settings.FUSION_IDENTITY_ORIGIN;
      const url = typeof origin === "string" ? URL.parse(origin) : null;
      return settings.APP_ENV === "stage" ? url?.protocol === "https:" : url?.hostname === "127.0.0.1";
    },
    { path: ["FUSION_IDENTITY_ORIGIN"] },
  );

/** The backend's settings. The entry point calls this once and passes the result down. */
export function loadBackendEnv(env: unknown): Result<BackendEnv, ConfigError> {
  const split = splitBackend.safeParse(env);
  return split.success ? parseRoleSettings(backend, env) : err(invalidSetting(split.error));
}

const gateway = z.discriminatedUnion("APP_ENV", [
  devSettings,
  stageSettings.extend({
    VERCEL_OWNER_ID: z.string().regex(/^team_[a-zA-Z0-9]+$/),
    VERCEL_PROJECT_ID: z.string().regex(/^prj_[a-zA-Z0-9]+$/),
    STAGE_DEPLOYMENT_IDS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.string().regex(/^dpl_[a-zA-Z0-9]+$/)).min(1)),
    // The operator's evidence record. The approval route validates it, so a bad record never stops the gateway.
    STAGE_APPROVAL_REMOVAL: z.string().optional(),
  }),
]);
export type GatewayEnv = z.infer<typeof gateway>;

/** The gateway's settings. The entry point calls this once and passes the result down. */
export function loadGatewayEnv(env: unknown): Result<GatewayEnv, ConfigError> {
  return parseSplitSettings(gateway, env);
}

/** The line a process prints before it refuses to start. It names the setting and never its value. */
export function configErrorLine({ code, field }: ConfigError): string {
  return JSON.stringify({ level: "error", event: "config.invalid", code, field });
}
