import { preflight } from "./startup";

async function start() {
  const checked = await preflight("backend", process.env);
  if (checked.kind === "error" || !("CATALOG_PORT" in checked.value)) {
    console.error("catalog.start.failed", checked.kind === "error" ? checked.error : "INVALID_ROLE");
    process.exitCode = 1;
    return;
  }
  const { CATALOG_PORT: port, CATALOG_HOST: host, CATALOG_SHUTDOWN_TIMEOUT_MS: shutdownTimeout } = checked.value;
  const { createCatalogServer } = await import("./http.js");
  const { startIndexedCatalog } = await import("./catalog/runtime.js");
  const index = await startIndexedCatalog(process.env);
  const server = createCatalogServer(
    undefined,
    undefined,
    undefined,
    index,
    async () => (await preflight("backend", process.env)).kind === "ok",
  );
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
    const deadline = setTimeout(
      () => {
        server.closeAllConnections();
        process.exit(process.exitCode ?? 0);
      },
      shutdownTimeout,
    );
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
