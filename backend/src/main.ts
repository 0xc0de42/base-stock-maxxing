import { createCatalogServer } from "./http";

const port = Number(process.env.CATALOG_PORT ?? "3001");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("CATALOG_PORT must be an integer from 1 to 65535.");
  process.exitCode = 1;
} else {
  const server = createCatalogServer();
  server.on("error", (error: Error) => { console.error("catalog.listen.failed", error.message); process.exitCode = 1; });
  server.listen(port, process.env.CATALOG_HOST ?? "127.0.0.1", () => console.info(`Catalog backend listening on port ${port}`));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    server.close(error => { if (error) { console.error("catalog.shutdown.failed", error.message); process.exitCode = 1; } });
    setTimeout(() => server.closeAllConnections(), 5_000).unref();
  });
}
