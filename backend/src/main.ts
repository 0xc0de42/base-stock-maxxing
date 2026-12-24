import { stageMaintenance } from "./catalog/maintenance";
import { configErrorLine, loadBackendEnv } from "./config/env";
import { identityHandler } from "./identity";
import { configuredIndexStart, verifiedRuntime, verifyRuntime } from "./startup";

async function start() {
  const loaded = loadBackendEnv(process.env);
  if (loaded.kind === "error") {
    console.error(configErrorLine(loaded.error));
    process.exitCode = 1;
    return;
  }
  const config = loaded.value;
  const checked = await verifyRuntime(config);
  if (checked.kind === "error") {
    console.error("catalog.start.failed", checked.error);
    process.exitCode = 1;
    return;
  }
  const { pin } = checked.value;
  const { CATALOG_PORT: port, CATALOG_HOST: host, CATALOG_SHUTDOWN_TIMEOUT_MS: shutdownTimeout } = config;
  const initial = config.APP_ENV === undefined ? undefined : await verifiedRuntime(config, pin);
  if (initial?.kind === "error") {
    console.error("catalog.start.failed", initial.error);
    process.exitCode = 1;
    return;
  }
  const current =
    initial &&
    (async () => {
      const observed = await verifiedRuntime(config, pin);
      if (observed.kind === "error") {
        console.warn("catalog.runtime.failed", observed.error);
        return undefined;
      }
      if (observed.value.generation !== initial.value.generation) {
        console.warn("catalog.runtime.failed", "GENERATION_CHANGED");
        return undefined;
      }
      return observed.value;
    });
  // These modules load node:sqlite, which prints a warning. A refused start prints only its own line.
  const { createCatalogServer } = await import("./http/server.js");
  const { startIndexedCatalog } = await import("./catalog/runtime.js");
  const maintenance = config.APP_ENV === "stage" ? stageMaintenance() : undefined;
  const index = await startIndexedCatalog(config, pin, configuredIndexStart(config), maintenance);
  const server = createCatalogServer(config, pin, {
    index,
    ready: async () => (current ? !!(await current()) : (await verifyRuntime(config, pin)).kind === "ok"),
    runtime: current,
    identity: current && identityHandler(config.FUSION_IDENTITY_DIRECTORY, config.FUSION_IDENTITY_ORIGIN),
  });
  if (maintenance) server.prependListener("request", (_request, response) => maintenance.track(response));
  server.on("error", (error: Error) => {
    console.error("catalog.listen.failed", error.message);
    process.exitCode = 1;
    void index?.stop();
  });
  server.listen(port, host, () => console.info(`Catalog backend listening on port ${port}`));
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
      if (error) console.error("catalog.shutdown.failed", error.message);
      process.exit(error ? 1 : (process.exitCode ?? 0));
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
void start().catch((error) => {
  console.error("catalog.start.failed", error instanceof Error ? error.name : "Unexpected startup failure");
  process.exitCode = 1;
});
