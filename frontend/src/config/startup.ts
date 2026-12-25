import type { FrontendEnvSource } from "./env";
import { consoleWriter, createLogger, type Logger } from "./logger";

/** The server's logger, at the level of `LOG_LEVEL`. Refused settings have no level, so it is then `info`. */
export function serverLogger(settings: FrontendEnvSource): Logger {
  const loaded = settings();
  return createLogger({ level: loaded.kind === "ok" ? loaded.value.LOG_LEVEL : undefined, write: consoleWriter });
}

/** Names a refused setting once, never its value. The server still starts: its routes answer 503 and the page says so. */
export function reportSettings(settings: FrontendEnvSource): void {
  const loaded = settings();
  const logger = serverLogger(settings);
  if (loaded.kind === "ok") return logger.debug("config.loaded", { deployment: loaded.value.APP_ENV ?? "local" });
  const { code, field } = loaded.error;
  logger.error("config.invalid", { code, field });
}

/**
 * Next.js calls this once when the server starts. The development server also compiles it for the edge runtime, where
 * the settings can't load. The build only leaves them out there if the condition is written like this.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { frontendEnv } = await import("./env.js");
    reportSettings(frontendEnv);
  }
}

/**
 * Next.js calls this when a page or a route throws, and then answers the request itself. The line names the route, not
 * the requested address or its headers. `digest` is what the browser gets in place of the error. The parameters are the
 * part used here of `Instrumentation.onRequestError`: importing that type would change `ProcessEnv` for the tools.
 */
export async function onRequestError(
  error: unknown,
  { method }: { method: string },
  { routePath, routeType }: { routePath: string; routeType: string },
): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { frontendEnv } = await import("./env.js");
    const digest = typeof error === "object" && error !== null && "digest" in error ? error.digest : undefined;
    serverLogger(frontendEnv).error("request.failed", { route: routePath, type: routeType, method, digest, error });
  }
}
