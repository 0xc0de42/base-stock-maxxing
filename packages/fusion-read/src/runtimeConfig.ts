import { isAbsolute } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

const integer = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
const file = z.string().trim().min(1).refine(isAbsolute);
const flag = z.enum(["0", "1"]);
const host = z.enum(["127.0.0.1", "0.0.0.0"]);
const port = integer(1, 65535);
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

const common = z.object({
  RPC_URL: z.string().refine(localRpc),
  RPC_REQUEST_TIMEOUT_MS: integer(1, 120000),
  FUSION_DEPLOYMENT_FILE: file,
  FUSION_BASE_FORK_FILE: file,
  DEMO_INDEXED_PRESET: flag,
  FUSION_IDENTITY_ORIGIN: origin,
  FUSION_IDENTITY_DIRECTORY: file,
});
const backend = common.extend({
  CATALOG_HOST: host,
  RPC_BATCH_MAX_COUNT: integer(1, 1000),
  RPC_BATCH_STALL_MS: integer(0, 120000),
  ROUTE_POLL_INTERVAL_MS: integer(1, 120000),
  CATALOG_SHUTDOWN_TIMEOUT_MS: integer(1, 120000),
  CATALOG_PORT: port,
  FUSION_VALUATION_INTERVAL_MS: integer(15000, 120000),
  FUSION_HISTORY_FILE: file,
  FUSION_LOCAL_ROUTE_REGISTRATION: flag,
  CLANKER_INDEX_ENABLED: flag,
  // Optional lower bound of launch indexing. The backend checks it against the deployments and the pin.
  CATALOG_INDEX_FROM_BLOCK: integer(0, Number.MAX_SAFE_INTEGER).optional(),
});
const frontend = common.extend({
  APP_HOST: host,
  DEMO_STATE_DIR: file,
  PORT: port,
  PUBLIC_APP_ORIGIN: origin,
  CATALOG_BACKEND_URL: origin,
  RPC_MAX_IN_FLIGHT: integer(1, 1000),
  CLANKER_BATCH_MAX_COUNT: integer(1, 1000),
  CLANKER_PREPARE_TIMEOUT_MS: integer(1, 60000),
  RPC_READS_PER_MINUTE: integer(1000, 1000000),
  METADATA_PUBLISHING: flag,
});
export type RuntimeConfig = z.infer<typeof backend> | z.infer<typeof frontend>;
export type ConfigError = {
  code: "RPC_URL_MISSING" | "RPC_URL_INVALID" | "LEGACY_RPC_VARIABLE" | "INVALID_SETTING";
  field: string;
};

export function runtimeConfig(
  role: "frontend" | "backend",
  env: NodeJS.ProcessEnv,
): Result<RuntimeConfig, ConfigError> {
  if (role === "backend" && env.APP_ENV !== undefined) {
    if (env.APP_ENV !== "dev" && env.APP_ENV !== "stage")
      return err({code: "INVALID_SETTING", field: "APP_ENV"});
    if (env.CATALOG_HOST !== "127.0.0.1")
      return err({code: "INVALID_SETTING", field: "CATALOG_HOST"});
    const identity = URL.parse(env.FUSION_IDENTITY_ORIGIN ?? "");
    if (env.APP_ENV === "stage" ? identity?.protocol !== "https:" : identity?.hostname !== "127.0.0.1")
      return err({code: "INVALID_SETTING", field: "FUSION_IDENTITY_ORIGIN"});
  }
  if (!env.RPC_URL?.trim()) return err({ code: "RPC_URL_MISSING", field: "RPC_URL" });
  if (!localRpc(env.RPC_URL)) return err({ code: "RPC_URL_INVALID", field: "RPC_URL" });
  for (const field of [
    "LOCAL_BASE_RPC_URL",
    "BASE_RPC_URL",
    "CLANKER_BASE_RPC_URL",
    "CSTOCKS_BASE_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
  ]) {
    if (env[field] !== undefined) return err({ code: "LEGACY_RPC_VARIABLE", field });
  }
  const result = (role === "frontend" ? frontend : backend).safeParse(env);
  if (!result.success)
    return err({ code: "INVALID_SETTING", field: String(result.error.issues[0]?.path[0]) });
  const config = result.data;
  if ("CATALOG_PORT" in config) {
    if (
      config.CLANKER_INDEX_ENABLED === "1"
        ? !file.safeParse(env.CLANKER_INDEX_FILE).success
        : env.CLANKER_INDEX_FILE !== undefined || config.FUSION_LOCAL_ROUTE_REGISTRATION !== "0"
    )
      return err({ code: "INVALID_SETTING", field: "CLANKER_INDEX_FILE" });
  } else if (config.FUSION_IDENTITY_ORIGIN !== config.PUBLIC_APP_ORIGIN) {
    return err({ code: "INVALID_SETTING", field: "PUBLIC_APP_ORIGIN" });
  } else if (config.METADATA_PUBLISHING === "1" ? !env.PINATA_JWT?.trim() : !!env.PINATA_JWT) {
    return err({ code: "INVALID_SETTING", field: "PINATA_JWT" });
  }
  return ok(config);
}
