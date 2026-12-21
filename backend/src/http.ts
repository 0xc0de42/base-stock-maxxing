import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime";
import { addressSchema, decodeAssetLoadRequest, decodeAssetLoadRequestV2, routeRequestSchema } from "@fusion/catalog-contracts";
import type { IndexedCatalog } from "./catalog/runtime";
import { createServer, type Server } from "node:http";
import { createConfiguredCollection } from "./assets/configured";
import { createAssetLoadServiceV2 } from "./assets/loadV2";
import { createAssetLoadService } from "./assets/load";
import { createCatalogHandler, createCatalogService } from "./catalog/service";
import { createAssetLoadHandler, LOAD_BODY_LIMIT } from "./assets/http";
import { createNestedHandler, nestedOperation } from "./nested/http";

/** One service instance owns process-local snapshots and continuation checkpoints. */
export function createCatalogServer(handler?: ReturnType<typeof createCatalogHandler>, loadHandler?: ReturnType<typeof createAssetLoadHandler>, trendingHandler?: ReturnType<typeof createAssetLoadHandler>, index?: IndexedCatalog, ready?: () => Promise<boolean>, runtime?: () => Promise<PublicRuntime | undefined>,
  identity?: ReturnType<typeof import("./identity").identityHandler>): Server {
  const collection = createConfiguredCollection();
  const nested = createNestedHandler();
  const routes = index?.eligibleRoutes;
  const catalog = handler ?? createCatalogHandler(createCatalogService(undefined, Date.now,
    routes ? hints => routes(undefined, hints) : undefined));
  const pickerIndex = index && {
    ...index.reader,
    eligibleRoutes: index.eligibleRoutes,
    preferredAddresses: (deploymentId: string) => index.routeCandidates?.(deploymentId).addresses ?? [],
    prioritizeRoutes: index.prioritizeRoutes,
  };
  const load = loadHandler ?? createAssetLoadHandler(createAssetLoadService(collection, Date.now, pickerIndex), "load",
    createAssetLoadServiceV2(collection, undefined, undefined, pickerIndex));
  const trending = trendingHandler ?? createAssetLoadHandler(createAssetLoadService(collection, Date.now, pickerIndex), "trending");
  const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => {
    const send = async () => {
      const url = new URL(request.url ?? "/", "http://catalog.local");
      if (runtime && identity && (url.pathname === "/api/v1/identity" || url.pathname.startsWith("/api/v1/identity/"))) {
        const result = await runtime() ? await identity(request, url.pathname)
          : Response.json({code:"FORK_UNAVAILABLE"}, {status:503});
        response.writeHead(result.status, {"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"});
        response.end(await result.text());
        return;
      }
      const routeCheck = url.pathname === "/api/v1/assets/route-check";
      const nestedRoute = nestedOperation(url.pathname);
      if (nestedRoute || routeCheck || url.pathname === "/api/v1/load" || url.pathname === "/api/v1/assets/trending") {
        if (request.method !== "POST") { response.writeHead(405, { allow: "POST" }); response.end(); return; }
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > LOAD_BODY_LIMIT) { response.writeHead(400, { "content-type": "application/json", "connection": "close" }); response.end(JSON.stringify({ code: "INVALID_QUERY" })); return; }
          chunks.push(bytes);
        }
        const body = Buffer.concat(chunks);
        if (index || routeCheck || nestedRoute) {
          let input: unknown;
          try { input = JSON.parse(body.toString("utf8")); } catch { input = undefined; }
          if (nestedRoute) {
            const controller = new AbortController();
            response.once("close", () => controller.abort());
            const valid = request.headers["content-type"]?.split(";")[0].trim() === "application/json"
              && request.headers["sec-fetch-site"] !== "cross-site" && input !== undefined;
            const result = valid ? await nested(nestedRoute, input, controller.signal)
              : { status: 400, body: { code: "INVALID_QUERY" } };
            response.writeHead(result.status, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify(result.body));
            return;
          }
          if (routeCheck) {
            const decoded = routeRequestSchema.safeParse(input);
            const valid = decoded.success && request.headers["content-type"]?.startsWith("application/json") &&
              request.headers["sec-fetch-site"] !== "cross-site";
            const status = !valid ? { code: "INVALID_QUERY" } : !index
              ? { status: "unavailable", reason: "INDEX_UNAVAILABLE" } : await index.check(decoded.data);
            response.writeHead(valid ? 200 : 400, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify(status));
            return;
          }
          const decoded = decodeAssetLoadRequestV2(input);
          const legacy = decoded.kind === "error" ? decodeAssetLoadRequest(input) : undefined;
          const operation = decoded.kind === "ok" ? decoded.value : legacy?.kind === "ok" ? legacy.value : undefined;
          const query = operation && "query" in operation ? operation.query : undefined;
          const address = addressSchema.safeParse(query?.filters.search.trim());
          const tokens = operation?.kind === "lookup" ? operation.addresses :
            query?.filters.sources.includes("clanker") && address.success ? [address.data] : [];
          if (tokens.length && index) {
            // Give new receipt evidence a bounded opportunity to join this response.
            let timer: NodeJS.Timeout | undefined;
            try {
              await Promise.race([Promise.all(tokens.map(token => index.prioritize(token))), new Promise<void>(done => {
                timer = setTimeout(done, 5000);
              })]);
            } finally { clearTimeout(timer); }
          }
        }
        const selectedHandler = url.pathname === "/api/v1/assets/trending" ? trending : load;
        const loaded = await selectedHandler(new Request(url, { method: "POST", body }));
        response.writeHead(loaded.status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(await loaded.text()); return;
      }
      if (request.method !== "GET") {
        response.writeHead(405, { allow: "GET", "cache-control": "no-store" }); response.end(); return;
      }
      let result: Response;
      if (url.pathname === "/api/v1/runtime" && runtime) {
        const verified = await runtime();
        result = verified ? Response.json(verified) : Response.json({code: "FORK_UNAVAILABLE"}, {status: 503});
      } else if (url.pathname === "/api/v1/health") {
        if (ready && !await ready()) {
          response.writeHead(503, {"content-type":"application/json","cache-control":"no-store"});
          response.end(JSON.stringify({status:"unavailable",code:"FORK_UNAVAILABLE"}));
          return;
        }
        const coverage = index?.reader.status();
        const routes = index?.routeCandidates?.();
        result = Response.json({ status: "ok", catalogProtocolVersion: 1,
          ...(routes && { recentRouteChecks: { block: routes.block, successfulCandidates: routes.addresses.length } }),
          ...(coverage && { clankerIndex: coverage.kind === "ok" ? coverage.value : { error: coverage.error.code } }) });
      } else if (url.pathname === "/api/v1/assets") {
        result = await catalog(new Request(url));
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
