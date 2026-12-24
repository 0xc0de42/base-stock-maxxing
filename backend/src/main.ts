import { stageMaintenance } from "./catalog/maintenance";
import { loadBackendEnv } from "./config/env";
import { createLogger, processWriter } from "./config/logger";
import { identityHandler } from "./identity";
import { configuredIndexStart, verifiedRuntime, verifyRuntime } from "./startup";

const write = processWriter();
/** Reports a start that fails. Errors print at every level, so it does not need LOG_LEVEL. */
const startLogger = createLogger({ write });

async function start() {
  const loaded = loadBackendEnv(process.env);
  if (loaded.kind === "error") {
    const { code, field } = loaded.error;
    startLogger.error("config.invalid", { code, field });
    process.exitCode = 1;
    return;
  }
  const config = loaded.value;
  const logger = createLogger({ level: config.LOG_LEVEL, write });
  const checked = await verifyRuntime(config);
  if (checked.kind === "error") {
    logger.error("catalog.start.failed", { code: checked.error });
    process.exitCode = 1;
    return;
  }
  const { pin } = checked.value;
  const { CATALOG_PORT: port, CATALOG_HOST: host, CATALOG_SHUTDOWN_TIMEOUT_MS: shutdownTimeout } = config;
  const initial = config.APP_ENV === undefined ? undefined : await verifiedRuntime(config, pin);
  if (initial?.kind === "error") {
    logger.error("catalog.start.failed", { code: initial.error });
    process.exitCode = 1;
    return;
  }
  const current =
    initial &&
    (async () => {
      const observed = await verifiedRuntime(config, pin);
      if (observed.kind === "error") {
        logger.warn("catalog.runtime.failed", { code: observed.error });
        return undefined;
      }
      if (observed.value.generation !== initial.value.generation) {
        logger.warn("catalog.runtime.failed", { code: "GENERATION_CHANGED" });
        return undefined;
      }
      return observed.value;
    });
  // These modules load node:sqlite, which prints a warning. A refused start prints only its own line.
  const { createCatalogServer } = await import("./http/server.js");
  const { startIndexedCatalog } = await import("./catalog/runtime.js");
  const maintenance = config.APP_ENV === "stage" ? stageMaintenance() : undefined;
  const index = await startIndexedCatalog(config, pin, logger, { from: configuredIndexStart(config), maintenance });
  const server = createCatalogServer(config, pin, logger, {
    index,
    ready: async () => (current ? !!(await current()) : (await verifyRuntime(config, pin)).kind === "ok"),
    runtime: current,
    identity: current && identityHandler(config.FUSION_IDENTITY_DIRECTORY, config.FUSION_IDENTITY_ORIGIN, logger),
  });
  if (maintenance) server.prependListener("request", (_request, response) => maintenance.track(response));
  server.on("error", (error: Error) => {
    logger.error("catalog.listen.failed", { error });
    process.exitCode = 1;
    void index?.stop();
  });
  server.listen(port, host, () => logger.info("catalog.listening"));
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    // Drain outstanding requests and checkpoint the index before closing the database.
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exit(process.exitCode ?? 0);
    }, shutdownTimeout);
    server.close(async (error) => {
      await index?.stop();
      clearTimeout(deadline);
      if (error) logger.error("catalog.shutdown.failed", { error });
      process.exit(error ? 1 : (process.exitCode ?? 0));
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
void start().catch((error) => {
  startLogger.error("catalog.start.failed", { name: error instanceof Error ? error.name : "unknown" });
  process.exitCode = 1;
});
