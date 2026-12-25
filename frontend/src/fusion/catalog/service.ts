import { RUNTIME_UPSTREAM_MAX_BYTES, RUNTIME_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { decodeRuntime, type PublicRuntime } from "../../../../packages/fusion-read/src/publicRuntime";
import {
  createHttpClient,
  type HttpClient,
  type HttpError,
  type ReplySchema,
} from "../../../../packages/http/src/client";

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

/** The HTTP client for the backend service. It sends every request through `serviceFetch`. */
export function serviceClient(fetcher: typeof fetch, settings: FrontendEnvSource = frontendEnv): HttpClient {
  return createHttpClient({ fetcher: (url, options) => serviceFetch(fetcher, url, options, settings) });
}

const runtimeSchema: ReplySchema<PublicRuntime> = {
  safeParse(value) {
    const runtime = decodeRuntime(value);
    return runtime.kind === "ok"
      ? { success: true, data: runtime.value }
      : { success: false, error: new Error("Invalid runtime") };
  },
};

/** What to throw when the runtime can't be read. `/api/config` answers with the message. */
function runtimeFailure(error: HttpError): unknown {
  switch (error.code) {
    case "NETWORK":
    case "INVALID_BODY":
      return error.cause;
    case "TIMEOUT":
      return new Error("The operation was aborted due to timeout");
    case "BODY_TOO_LARGE":
      return new Error("Body limit exceeded");
    case "STATUS":
    case "CANCELLED":
      return new Error("Runtime unavailable");
  }
}

export async function remoteRuntime(settings: FrontendEnvSource): Promise<PublicRuntime> {
  const runtime = await serviceClient(fetch, settings).read(
    { url: "/api/v1/runtime", timeoutMs: RUNTIME_UPSTREAM_TIMEOUT_MS, maxBytes: RUNTIME_UPSTREAM_MAX_BYTES },
    runtimeSchema,
  );
  if (runtime.kind === "error") throw runtimeFailure(runtime.error);
  return runtime.value;
}
