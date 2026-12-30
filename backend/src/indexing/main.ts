import { createLogger, processWriter } from "../config/logger.js";
import { startApplication } from "./application.js";
import { loadApplicationSettings } from "./config.js";
import type { IndexedFeatures } from "./features.js";

// Unavailable features must fail closed, without provider or legacy fallbacks.
const features: IndexedFeatures = {
  assets: async () => Response.json({ code: "INDEX_UNAVAILABLE" }, { status: 503 }),
  nested: async () => ({ status: 503, body: { code: "INDEX_UNAVAILABLE" } }),
};

const write = processWriter();
function fatal(cause: unknown): never {
  createLogger({ write }).error("fusion.unexpected", { name: cause instanceof Error ? cause.name : "unknown" });
  process.exit(1);
}

async function main() {
  const config = await loadApplicationSettings({ ...process.env });
  if (config.kind === "error") {
    createLogger({ write }).error("fusion.settings", config.error);
    process.exitCode = 1;
    return;
  }
  const settings = config.value;
  const logger = createLogger({ write, level: settings.http.LOG_LEVEL });
  const started = await startApplication(settings, features, logger);
  if (started.kind === "error") {
    logger.error("fusion.start", started.error);
    process.exitCode = 1;
    return;
  }
  logger.info("fusion.listening", { profile: settings.http.APP_ENV, port: settings.http.CATALOG_PORT });
  process.on("SIGHUP", () => {
    settings
      .reloadPreview()
      .then((result) => {
        if (result.kind === "error") logger.warn("fusion.preview.rejected", result.error);
        else logger.info("fusion.preview.reloaded");
      })
      .catch(fatal);
  });
  const api = started.value;
  function stop() {
    api
      .stop()
      .then((result) => {
        if (result.kind === "error") {
          logger.error("fusion.shutdown", { code: result.error.code });
          process.exit(1);
        }
        logger.info("fusion.stopped");
      })
      .catch(fatal);
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

process.once("uncaughtException", fatal);
process.once("unhandledRejection", fatal);
main().catch(fatal);
