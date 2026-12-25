import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ok, type Option, type Result } from "@fusion/catalog-contracts";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import type { PublicRuntime } from "../../../packages/fusion-read/src/publicRuntime";
import type { CollectionRead } from "../assets/collection";
import { createConfiguredCollection } from "../assets/configured";
import { createAssetLoadHandler, LOAD_BODY_LIMIT } from "../assets/http";
import type { AssetLaunchIndex } from "../assets/indexedPages";
import { createAssetLoadService } from "../assets/load";
import { createAssetLoadServiceV2 } from "../assets/loadV2";
import { createProviderReader } from "../catalog/providers";
import type { IndexedCatalog } from "../catalog/runtime";
import { createCatalogHandler, createCatalogService } from "../catalog/service";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import type { identityHandler } from "../identity";
import { createNestedHandler, nestedOperation } from "../nested/http";
import type { UnexpectedError } from "../startup";
import { readBounded } from "./body";
import { JSON_NO_STORE, relay, sendEmpty, sendFailure, sendJson } from "./reply";
import { serveAssetLoad, type WebHandler } from "./routes/assetLoad";
import { serveNested } from "./routes/nested";
import { serveRouteCheck } from "./routes/routeCheck";
import { healthResponse, runtimeResponse } from "./routes/status";

type IdentityHandler = ReturnType<typeof identityHandler>;

interface CatalogServerOptions {
  /** GET /api/v1/assets. Defaults to the provider-backed catalog. */
  catalog?: WebHandler;
  /** POST /api/v1/load. Defaults to a service over the configured collection. */
  load?: WebHandler;
  /** POST /api/v1/assets/trending. Defaults to a service over the configured collection. */
  trending?: WebHandler;
  /** The persistent launch index, present when indexing is enabled. */
  index?: IndexedCatalog;
  /** Health readiness. Without it, health always reports ok. */
  ready?: () => Promise<Result<boolean, UnexpectedError>>;
  /** The public runtime, or none while it can't be verified. It enables GET /api/v1/runtime and gates identity. */
  runtime?: () => Promise<Result<Option<PublicRuntime>, UnexpectedError>>;
  /** Identity documents, served only when `runtime` is also given. */
  identity?: IdentityHandler;
}

const IDENTITY_PATH = "/api/v1/identity";
const LOAD_PATH = "/api/v1/load";
const TRENDING_PATH = "/api/v1/assets/trending";
const ROUTE_CHECK_PATH = "/api/v1/assets/route-check";

/** The launch index as the asset load services read it. */
function launchIndex(index: IndexedCatalog): AssetLaunchIndex {
  return {
    ...index.reader,
    eligibleRoutes: index.eligibleRoutes,
    preferredAddresses: (deploymentId: string) => index.routeCandidates?.(deploymentId).addresses ?? [],
    prioritizeRoutes: index.prioritizeRoutes,
  };
}

/** Handlers not supplied by the caller. Load and Trending share one configured collection. */
function defaultHandlers(config: BackendEnv, pin: BasePin, logger: Logger, options: CatalogServerOptions) {
  const { index } = options;
  const picker = index && launchIndex(index);
  let collection: CollectionRead | undefined;
  const configured = () => (collection ??= createConfiguredCollection(config, pin, logger));
  const routes = index?.eligibleRoutes;
  return {
    catalog:
      options.catalog ??
      createCatalogHandler(
        createCatalogService(
          createProviderReader(config, logger),
          Date.now,
          routes ? (hints) => routes(undefined, hints) : undefined,
        ),
      ),
    load:
      options.load ??
      createAssetLoadHandler({
        mode: "load",
        v1: createAssetLoadService(configured(), Date.now, picker),
        v2: createAssetLoadServiceV2(configured(), { logger, index: picker }),
      }),
    trending:
      options.trending ??
      createAssetLoadHandler({ mode: "trending", v1: createAssetLoadService(configured(), Date.now, picker) }),
    nested: createNestedHandler(config, pin, logger),
  };
}

/**
 * The catalog HTTP service over the fork at `pin`, which startup verified. One
 * instance owns process-local snapshots and continuation checkpoints. Expected
 * failures keep their contract codes; unexpected defects are logged here and
 * answered with a generic 500.
 */
export function createCatalogServer(
  config: BackendEnv,
  pin: BasePin,
  logger: Logger,
  options: CatalogServerOptions = {},
): Server {
  const { index, ready, runtime, identity } = options;
  const handlers = defaultHandlers(config, pin, logger, options);

  async function servePost(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (request.method !== "POST") return sendEmpty(response, 405, { allow: "POST" });
    const body = await readBounded(request, LOAD_BODY_LIMIT);
    if (body.kind === "error") {
      return sendJson(
        response,
        400,
        { code: "INVALID_QUERY" },
        { "content-type": "application/json", connection: "close" },
      );
    }
    const nested = nestedOperation(url.pathname);
    if (nested) {
      return serveNested(request, response, { operation: nested, body: body.value, handler: handlers.nested });
    }
    if (url.pathname === ROUTE_CHECK_PATH) return serveRouteCheck(request, response, body.value, index);
    const handler = url.pathname === TRENDING_PATH ? handlers.trending : handlers.load;
    return serveAssetLoad(response, { url, body: body.value, handler, index });
  }

  function failUnexpected(response: ServerResponse, error: unknown): void {
    logger.error("catalog.http.unexpected", { error });
    sendFailure(response, 500, { code: "INTERNAL_ERROR" });
  }

  async function getResponse(url: URL): Promise<Result<Response, UnexpectedError>> {
    switch (url.pathname) {
      case "/api/v1/runtime":
        if (runtime) return runtimeResponse(runtime);
        break;
      case "/api/v1/health":
        return healthResponse(ready, index);
      case "/api/v1/assets":
        return ok(await handlers.catalog(new Request(url)));
    }
    return ok(Response.json({ code: "NOT_FOUND" }, { status: 404 }));
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://catalog.local");
    const path = url.pathname;
    if (runtime && identity && (path === IDENTITY_PATH || path.startsWith(IDENTITY_PATH + "/"))) {
      const verified = await runtime();
      if (verified.kind === "error") return failUnexpected(response, verified.error.cause);
      const result =
        verified.value.kind === "some"
          ? await identity(request, path)
          : Response.json({ code: "FORK_UNAVAILABLE" }, { status: 503 });
      return relay(response, result, { ...JSON_NO_STORE, "x-content-type-options": "nosniff" });
    }
    const post =
      path === LOAD_PATH || path === TRENDING_PATH || path === ROUTE_CHECK_PATH || nestedOperation(path) !== undefined;
    if (post) return servePost(request, response, url);
    if (request.method !== "GET") return sendEmpty(response, 405, { allow: "GET", "cache-control": "no-store" });
    const result = await getResponse(url);
    if (result.kind === "error") return failUnexpected(response, result.error.cause);
    return relay(response, result.value);
  }

  const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => {
    dispatch(request, response).catch((error: unknown) => failUnexpected(response, error));
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 55_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
