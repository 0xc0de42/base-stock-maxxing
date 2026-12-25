import { isAbsolute } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

export const integerSetting = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
export const fileSetting = z.string().trim().min(1).refine(isAbsolute);
export const flagSetting = z.enum(["0", "1"]);
export const hostSetting = z.enum(["127.0.0.1", "0.0.0.0"]);
export const portSetting = integerSetting(1, 65535);
const origin = z.string().refine((value) => {
  const url = URL.parse(value);
  return url && ["http:", "https:"].includes(url.protocol) && value === url.origin;
});

export function localRpc(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return (
    !!url?.port &&
    Number(url.port) > 0 &&
    url.origin === "http://127.0.0.1:" + url.port &&
    (value === url.origin || value === url.origin + "/")
  );
}

/** Settings the frontend and the backend read alike. */
export const sharedSettings = z.object({
  RPC_URL: z.string().refine(localRpc),
  RPC_REQUEST_TIMEOUT_MS: integerSetting(1, 120000),
  FUSION_DEPLOYMENT_FILE: fileSetting,
  // Optional companion index. The deployment reader checks the path and reports DEPLOYMENT_INVALID.
  FUSION_INDEX_DEPLOYMENT_FILE: z.string().optional(),
  FUSION_BASE_FORK_FILE: fileSetting,
  DEMO_INDEXED_PRESET: flagSetting,
  FUSION_IDENTITY_ORIGIN: origin,
  FUSION_IDENTITY_DIRECTORY: fileSetting,
});
const frontend = sharedSettings
  .extend({
    APP_HOST: hostSetting,
    DEMO_STATE_DIR: fileSetting,
    PORT: portSetting,
    PUBLIC_APP_ORIGIN: origin,
    CATALOG_BACKEND_URL: origin,
    RPC_MAX_IN_FLIGHT: integerSetting(1, 1000),
    CLANKER_BATCH_MAX_COUNT: integerSetting(1, 1000),
    CLANKER_PREPARE_TIMEOUT_MS: integerSetting(1, 60000),
    RPC_READS_PER_MINUTE: integerSetting(1000, 1000000),
    METADATA_PUBLISHING: flagSetting,
    PINATA_JWT: z.string().optional(),
  })
  .refine((config) => config.FUSION_IDENTITY_ORIGIN === config.PUBLIC_APP_ORIGIN, {
    path: ["PUBLIC_APP_ORIGIN"],
  })
  .refine(
    (config) => (config.METADATA_PUBLISHING === "1" ? !!config.PINATA_JWT?.trim() : !config.PINATA_JWT),
    { path: ["PINATA_JWT"] },
  )
  // The publisher reads the secret itself, so the checked settings leave it out.
  .transform(({ PINATA_JWT: _secret, ...config }) => config);
export type FrontendConfig = z.infer<typeof frontend>;
export type ConfigError = {
  code: "RPC_URL_MISSING" | "RPC_URL_INVALID" | "LEGACY_RPC_VARIABLE" | "INVALID_SETTING";
  field: string;
};

/** Names the first refused setting, never its value. Input that is not an object is reported as ENVIRONMENT. */
export function invalidSetting(error: z.ZodError): ConfigError {
  return { code: "INVALID_SETTING", field: String(error.issues[0]?.path[0] ?? "ENVIRONMENT") };
}

/** Checks the local endpoint, refuses the legacy RPC variables, then applies the role's schema. */
export function parseRoleSettings<T>(schema: z.ZodType<T>, env: unknown): Result<T, ConfigError> {
  const settings = z.looseObject({}).safeParse(env);
  if (!settings.success) return err(invalidSetting(settings.error));
  const endpoint = settings.data.RPC_URL;
  if (typeof endpoint !== "string" || !endpoint.trim())
    return err({ code: "RPC_URL_MISSING", field: "RPC_URL" });
  if (!localRpc(endpoint)) return err({ code: "RPC_URL_INVALID", field: "RPC_URL" });
  for (const field of [
    "LOCAL_BASE_RPC_URL",
    "BASE_RPC_URL",
    "CLANKER_BASE_RPC_URL",
    "CSTOCKS_BASE_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
  ]) {
    if (settings.data[field] !== undefined) return err({ code: "LEGACY_RPC_VARIABLE", field });
  }
  const result = schema.safeParse(env);
  return result.success ? ok(result.data) : err(invalidSetting(result.error));
}

export function frontendConfig(env: unknown): Result<FrontendConfig, ConfigError> {
  return parseRoleSettings(frontend, env);
}
