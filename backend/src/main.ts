import { err, ok, type Result } from "@fusion/catalog-contracts";
import { bootstrap, type Service } from "./bootstrap";
import { stageMaintenance } from "./catalog/maintenance";
import { loadBackendEnv, type BackendEnv } from "./config/env";
import type { Logger } from "./config/logger";
import { identityHandler } from "./identity";
import { configuredIndexStart, verifiedRuntime, verifyRuntime } from "./startup";

async function start(config: BackendEnv, logger: Logger): Promise<Result<Service, string>> {
  const checked = await verifyRuntime(config);
  if (checked.kind === "error") return checked;
  const { pin } = checked.value;
  const initial = config.APP_ENV === undefined ? undefined : await verifiedRuntime(config, pin);
  if (initial?.kind === "error") return err(initial.error);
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
  const indexed = await startIndexedCatalog(config, pin, logger, { from: configuredIndexStart(config), maintenance });
  if (indexed.kind === "error") return indexed;
  const index = indexed.value.kind === "some" ? indexed.value.value : undefined;
  const server = createCatalogServer(config, pin, logger, {
    index,
    ready: async () => (current ? !!(await current()) : (await verifyRuntime(config, pin)).kind === "ok"),
    runtime: current,
    identity: current && identityHandler(config.FUSION_IDENTITY_DIRECTORY, config.FUSION_IDENTITY_ORIGIN, logger),
  });
  if (maintenance) server.prependListener("request", (_request, response) => maintenance.track(response));
  return ok({
    servers: [server],
    listen() {
      server.listen(config.CATALOG_PORT, config.CATALOG_HOST, () => logger.info("catalog.listening"));
    },
    // Checkpoints the index and closes its database.
    async stop() {
      await index?.stop();
    },
    shutdownTimeoutMs: config.CATALOG_SHUTDOWN_TIMEOUT_MS,
  });
}

bootstrap("catalog", loadBackendEnv(process.env), start);
