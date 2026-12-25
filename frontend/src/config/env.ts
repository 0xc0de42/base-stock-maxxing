import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { frontendConfig, type ConfigError, type FrontendConfig } from "../../../packages/fusion-read/src/runtimeConfig";
import { splitFrontend, type SplitFrontend } from "../../../packages/fusion-read/src/splitConfig";
import { LOG_LEVELS, type LogLevel } from "./logger";

/** The local app reads its own fork and files. It is the one without an `APP_ENV`. */
export type LocalFrontendEnv = FrontendConfig & { APP_ENV?: undefined };
/** The server's settings. Compare `APP_ENV` first: a split deployment has a gateway instead of a fork and files. */
export type FrontendEnv = (LocalFrontendEnv | SplitFrontend) & { LOG_LEVEL?: LogLevel };
/** Where server code takes its settings from. Routes use `frontendEnv`, and a test passes its own. */
export type FrontendEnvSource = () => Result<FrontendEnv, ConfigError>;

const logging = z.object({ LOG_LEVEL: z.enum(LOG_LEVELS).optional() });

/** Checks the server's settings. Any `APP_ENV`, also an empty one, asks for a split deployment. */
export function loadFrontendEnv(env: unknown): Result<FrontendEnv, ConfigError> {
  const settings = z.looseObject({}).safeParse(env);
  const app = settings.success && settings.data.APP_ENV !== undefined ? splitFrontend(env) : frontendConfig(env);
  if (app.kind === "error") return app;
  const level = logging.safeParse(env);
  return level.success ? ok({ ...app.value, ...level.data }) : err({ code: "INVALID_SETTING", field: "LOG_LEVEL" });
}

let loaded: Option<Result<FrontendEnv, ConfigError>> = none();

/** The settings of this process, loaded on first use and then kept. For the server only. */
export function frontendEnv(): Result<FrontendEnv, ConfigError> {
  if (loaded.kind === "some") return loaded.value;
  const result = loadFrontendEnv(process.env);
  loaded = some(result);
  return result;
}

/**
 * The secret for publishing metadata, or none if this server doesn't publish. `FrontendEnv` leaves it out, so only the
 * metadata upload has it. `loadFrontendEnv` checks that it is there exactly when `METADATA_PUBLISHING` is on.
 */
export function metadataToken(): Option<string> {
  const token = process.env.PINATA_JWT;
  return token ? some(token) : none();
}
