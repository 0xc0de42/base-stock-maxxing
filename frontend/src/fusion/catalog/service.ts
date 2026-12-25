import { RUNTIME_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { decodeRuntime } from "../../../../packages/fusion-read/src/publicRuntime";

const refused = () => Response.json({ code: "INVALID_SERVICE_CONFIG" }, { status: 503 });

/**
 * Sends a request to the backend service: the catalog of the local app, or the gateway of a split deployment. The
 * gateway gets the service token and never the browser's cookies. Refused settings answer 503, and nothing is sent.
 */
export async function serviceFetch(
  fetcher: typeof fetch,
  target: string | URL,
  options: RequestInit,
  settings: FrontendEnvSource = frontendEnv,
): Promise<Response> {
  const loaded = settings();
  if (loaded.kind === "error") return refused();
  const config = loaded.value;
  if (config.APP_ENV === undefined) return fetcher(new URL(target, config.CATALOG_BACKEND_URL), options);
  const url = new URL(target, config.BACKEND_URL);
  if (url.origin !== config.BACKEND_URL || !url.pathname.startsWith("/api/v1/")) return refused();
  const token =
    config.APP_ENV === "dev" ? config.BACKEND_SERVICE_TOKEN : await (await import("@vercel/oidc")).getVercelOidcToken();
  const headers = new Headers(options.headers);
  headers.delete("cookie");
  headers.set("authorization", "Bearer " + token);
  return fetcher(url, { ...options, headers, redirect: "error", credentials: "omit", cache: "no-store" });
}

export async function remoteRuntime(settings: FrontendEnvSource) {
  const options = { signal: AbortSignal.timeout(RUNTIME_UPSTREAM_TIMEOUT_MS) };
  const response = await serviceFetch(fetch, "/api/v1/runtime", options, settings);
  if (!response.ok) throw new Error("Runtime unavailable");
  const { readJson } = await import("./load-proxy.js");
  const result = decodeRuntime(await readJson(response, 1_000_000));
  if (result.kind === "error") throw new Error("Invalid runtime");
  return result.value;
}
