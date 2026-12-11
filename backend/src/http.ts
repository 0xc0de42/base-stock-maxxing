import { createServer, type Server } from "node:http";
import { createConfiguredCollection } from "./assets/configured";
import { createAssetLoadServiceV2 } from "./assets/loadV2";
import { createAssetLoadService } from "./assets/load";
import { createCatalogHandler } from "./catalog/service";
import { createAssetLoadHandler, LOAD_BODY_LIMIT } from "./assets/http";

/** One service instance owns process-local snapshots and continuation checkpoints. */
export function createCatalogServer(handler = createCatalogHandler(), loadHandler?: ReturnType<typeof createAssetLoadHandler>, trendingHandler?: ReturnType<typeof createAssetLoadHandler>): Server {
  const collection = createConfiguredCollection();
  const load = loadHandler ?? createAssetLoadHandler(createAssetLoadService(collection), "load", createAssetLoadServiceV2(collection));
  const trending = trendingHandler ?? createAssetLoadHandler(createAssetLoadService(collection), "trending");
  const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => {
    const send = async () => {
      const url = new URL(request.url ?? "/", "http://catalog.local");
      if (url.pathname === "/api/v1/load" || url.pathname === "/api/v1/assets/trending") {
        if (request.method !== "POST") { response.writeHead(405, { allow: "POST" }); response.end(); return; }
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > LOAD_BODY_LIMIT) { response.writeHead(400, { "content-type": "application/json", "connection": "close" }); response.end(JSON.stringify({ code: "INVALID_QUERY" })); return; }
          chunks.push(bytes);
        }
        const selectedHandler = url.pathname === "/api/v1/assets/trending" ? trending : load;
        const loaded = await selectedHandler(new Request(url, { method: "POST", body: Buffer.concat(chunks) }));
        response.writeHead(loaded.status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(await loaded.text()); return;
      }
      if (request.method !== "GET") {
        response.writeHead(405, { allow: "GET", "cache-control": "no-store" }); response.end(); return;
      }
      let result: Response;
      if (url.pathname === "/api/v1/health") {
        result = Response.json({ status: "ok", catalogProtocolVersion: 1 });
      } else if (url.pathname === "/api/v1/assets") {
        result = await handler(new Request(url));
      } else {
        result = Response.json({ code: "NOT_FOUND" }, { status: 404 });
      }
      response.writeHead(result.status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(await result.text());
    };
    void send().catch((error: unknown) => {
      console.error("catalog.http.unexpected", error);
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ code: "INTERNAL_ERROR" }));
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 55_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
