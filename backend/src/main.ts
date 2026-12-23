import { stageMaintenance } from "./catalog/maintenance";
import { identityHandler } from "./identity";
import { configuredIndexStart, preflight, verifiedRuntime } from "./startup";

async function start() {
  const checked = await preflight("backend", process.env);
  if (checked.kind === "error" || !("CATALOG_PORT" in checked.value)) {
    console.error("catalog.start.failed", checked.kind === "error" ? checked.error : "INVALID_ROLE");
    process.exitCode = 1;
    return;
  }
  const {
    CATALOG_PORT: port,
    CATALOG_HOST: host,
    CATALOG_SHUTDOWN_TIMEOUT_MS: shutdownTimeout,
  } = checked.value;
  const initial = process.env.APP_ENV === undefined ? undefined : await verifiedRuntime(process.env);
  if (initial?.kind === "error") {
    console.error("catalog.start.failed", initial.error);
    process.exitCode = 1;
    return;
  }
  const current =
    initial &&
    (async () => {
      const observed = await verifiedRuntime(process.env);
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
  const { createCatalogServer } = await import("./http.js");
  const { startIndexedCatalog } = await import("./catalog/runtime.js");
  const maintenance = process.env.APP_ENV === "stage" ? stageMaintenance() : undefined;
  const index = await startIndexedCatalog(process.env, configuredIndexStart(checked.value), maintenance);
  const server = createCatalogServer(
    undefined,
    undefined,
    undefined,
    index,
    async () => (current ? !!(await current()) : (await preflight("backend", process.env)).kind === "ok"),
    current,
    current && identityHandler(checked.value.FUSION_IDENTITY_DIRECTORY, checked.value.FUSION_IDENTITY_ORIGIN),
  );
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
