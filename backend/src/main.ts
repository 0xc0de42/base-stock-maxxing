import { createCatalogServer } from "./http";

const port = Number(process.env.CATALOG_PORT ?? "3001");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("CATALOG_PORT must be an integer from 1 to 65535.");
  process.exitCode = 1;
} else {
  const server = createCatalogServer();
  server.on("error", (error: Error) => { console.error("catalog.listen.failed", error.message); process.exitCode = 1; });
  server.listen(port, process.env.CATALOG_HOST ?? "127.0.0.1", () => console.info(`Catalog backend listening on port ${port}`));
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    // Read-only provider jobs can outlive the last response. Bound shutdown after
    // draining HTTP requests; no transaction or persistent write is interrupted.
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exit(process.exitCode ?? 0);
    }, 5_000);
    server.close(error => {
      clearTimeout(deadline);
      if (error) console.error("catalog.shutdown.failed", error.message);
      process.exit(error ? 1 : process.exitCode ?? 0);
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
