import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

const stageOrigin = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    url.origin === value &&
    url.hostname.includes(".") &&
    !url.hostname.endsWith(".localhost") &&
    !/^[0-9.]+$/.test(url.hostname)
  );
});
const dev = z.object({
  APP_ENV: z.literal("dev"),
  PUBLIC_APP_ORIGIN: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
    .refine((value) => !!URL.parse(value)),
  BACKEND_AUTH_MODE: z.literal("token"),
  BACKEND_SERVICE_TOKEN: z.string().regex(/^\S{32,}$/),
});
const stage = z.object({
  APP_ENV: z.literal("stage"),
  PUBLIC_APP_ORIGIN: stageOrigin,
  BACKEND_AUTH_MODE: z.literal("oidc"),
  BACKEND_SERVICE_TOKEN: z.never().optional(),
});
const gateway = z.discriminatedUnion("APP_ENV", [
  dev,
  stage.extend({
    VERCEL_OWNER_ID: z.string().regex(/^team_[a-zA-Z0-9]+$/),
    VERCEL_PROJECT_ID: z.string().regex(/^prj_[a-zA-Z0-9]+$/),
    STAGE_DEPLOYMENT_IDS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.string().regex(/^dpl_[a-zA-Z0-9]+$/)).min(1)),
  }),
]);
const frontend = z
  .discriminatedUnion("APP_ENV", [
    dev.extend({
      APP_HOST: z.literal("0.0.0.0"),
      PORT: z.literal("3000"),
      BACKEND_URL: z.literal("http://gateway:8080"),
      WALLET_RPC_URL: z.literal("http://127.0.0.1:8546"),
    }),
    stage.extend({ BACKEND_URL: stageOrigin, WALLET_RPC_URL: stageOrigin }),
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
    RPC_READS_PER_MINUTE: limit(1_000_000, 1000),
    RPC_REQUEST_TIMEOUT_MS: limit(120000),
    CLANKER_BATCH_MAX_COUNT: limit(1000),
    CLANKER_PREPARE_TIMEOUT_MS: limit(60000),
  }),
);

export type SplitFrontend = z.infer<typeof client>;
export type SplitGateway = z.infer<typeof gateway>;
type ConfigError = { code: "INVALID_SETTING"; field: string };

function parse<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): Result<T, ConfigError> {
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
    if (env[field] !== undefined) return err({ code: "INVALID_SETTING", field });
  }
  const result = schema.safeParse(env);
  return result.success
    ? ok(result.data)
    : err({ code: "INVALID_SETTING", field: String(result.error.issues[0]?.path[0] ?? "ORIGIN") });
}

export function splitFrontend(env: NodeJS.ProcessEnv): Result<SplitFrontend, ConfigError> {
  return parse(client, env);
}

export function splitGateway(env: NodeJS.ProcessEnv): Result<SplitGateway, ConfigError> {
  return parse(gateway, env);
}
