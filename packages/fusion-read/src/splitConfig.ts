import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { devSettings, hostSetting, portSetting, stageOrigin, stageSettings } from "./serviceSettings";

export { devSettings, stageSettings };

const frontend = z
  .discriminatedUnion("APP_ENV", [
    devSettings.extend({
      APP_ENV: z.literal("demo"),
      APP_HOST: hostSetting,
      PORT: portSetting,
      BACKEND_URL: z.literal("http://127.0.0.1:3001"),
      WALLET_RPC_URL: z.literal("http://127.0.0.1:8546"),
    }),
    devSettings.extend({
      APP_HOST: z.literal("web"),
      PORT: z.literal("3000"),
      BACKEND_URL: z.literal("http://backend:3001"),
      WALLET_RPC_URL: z.literal("http://127.0.0.1:8546"),
    }),
    // The API has no public route in either Compose deployment.
    stageSettings.extend({
      APP_HOST: z.literal("web"),
      PORT: z.literal("3000"),
      BACKEND_URL: z.literal("http://backend:3001"),
      WALLET_RPC_URL: stageOrigin,
    }),
  ])
  .refine(
    (config) => new Set([config.PUBLIC_APP_ORIGIN, config.BACKEND_URL, config.WALLET_RPC_URL]).size === 3,
  );

const limit = (max: number, min = 1) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
const client = frontend.and(
  z.object({
    EXPECTED_CHAIN_ID: z.literal("31337"),
    METADATA_PUBLISHING: z.literal("0"),
    RPC_MAX_IN_FLIGHT: limit(1000),
    RPC_REQUEST_TIMEOUT_MS: limit(120000),
    CLANKER_BATCH_MAX_COUNT: limit(1000),
    CLANKER_PREPARE_TIMEOUT_MS: limit(60000),
  }),
);

export type SplitFrontend = z.infer<typeof client>;
export type SplitConfigError = { code: "INVALID_SETTING"; field: string };

/** Inside Compose, the browser's wallet RPC is the fork service's restricted listener. */
export function walletReadOrigin(config: SplitFrontend): string {
  return config.APP_ENV === "demo" ? config.WALLET_RPC_URL : "http://anvil:8546";
}

/** Refuses the settings that belong to the backend, Anvil or the archive, then applies the role's schema. */
export function parseSplitSettings<T>(schema: z.ZodType<T>, env: unknown): Result<T, SplitConfigError> {
  const settings = z.looseObject({}).safeParse(env);
  if (!settings.success) return err({ code: "INVALID_SETTING", field: "ENVIRONMENT" });
  for (const field of [
    "BASE_RPC_URL",
    "LOCAL_BASE_RPC_URL",
    "CLANKER_BASE_RPC_URL",
    "CSTOCKS_BASE_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
    "RPC_URL",
    "FUSION_DEPLOYMENT_FILE",
    "FUSION_BASE_FORK_FILE",
    "FUSION_IDENTITY_DIRECTORY",
    "DEMO_STATE_DIR",
    "PINATA_JWT",
    "CATALOG_BACKEND_URL",
  ]) {
    if (settings.data[field] !== undefined) return err({ code: "INVALID_SETTING", field });
  }
  const result = schema.safeParse(env);
  return result.success
    ? ok(result.data)
    : err({ code: "INVALID_SETTING", field: String(result.error.issues[0]?.path[0] ?? "ORIGIN") });
}

export function splitFrontend(env: unknown): Result<SplitFrontend, SplitConfigError> {
  return parseSplitSettings(client, env);
}
