import assert from "node:assert/strict";
import { err } from "@fusion/catalog-contracts";
import { loadFusionHttpSettings } from "../../backend/src/config/fusion.js";
import { fusionListener } from "../../backend/src/http/listener.js";
import { productRoutes, type FusionHandlers } from "../../backend/src/http/routes/product.js";
import { settingsFrom, splitEnvironment } from "./frontend-settings.mts";
import { silentLogger } from "./log.mts";

export const proxySettings = settingsFrom(splitEnvironment);
export const apiHeaders = {
  authorization: "Bearer " + splitEnvironment.BACKEND_SERVICE_TOKEN,
  "content-type": "application/json",
};

/** The same authenticated request dispatcher used by the deployment. No status sockets or upstream connections. */
export function apiListener(handlers: Partial<FusionHandlers> = {}, directory = "/nonexistent/identities") {
  const loaded = loadFusionHttpSettings({
    APP_ENV: "dev",
    BACKEND_AUTH_MODE: "token",
    BACKEND_SERVICE_TOKEN: splitEnvironment.BACKEND_SERVICE_TOKEN,
    PUBLIC_APP_ORIGIN: splitEnvironment.PUBLIC_APP_ORIGIN,
    FUSION_IDENTITY_DIRECTORY: directory,
    CATALOG_HOST: "127.0.0.1",
    CATALOG_PORT: "3001",
    CATALOG_SHUTDOWN_TIMEOUT_MS: "1000",
  });
  assert.equal(loaded.kind, "ok");
  const unavailable = async () => Response.json({ code: "UNAVAILABLE" }, { status: 503 });
  return fusionListener(
    silentLogger,
    productRoutes(
      loaded.value,
      {
        status: async () => err({ code: "FORK_UNAVAILABLE" }),
        catalog: unavailable,
        load: unavailable,
        trending: unavailable,
        nested: async () => ({ status: 503, body: { code: "UNAVAILABLE" } }),
        check: async () => ({ status: "retry", reason: "INDEXING" }),
        ...handlers,
      },
      silentLogger,
    ),
  );
}
