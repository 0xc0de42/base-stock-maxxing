import { err, none, ok, type Result } from "@fusion/catalog-contracts";
import { RUNTIME_UPSTREAM_MAX_BYTES, RUNTIME_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { decodeRuntime, type PublicRuntime } from "../../../../packages/fusion-read/src/publicRuntime";
import { readServiceToken } from "../../../../packages/fusion-read/src/serviceCredential";
import {
  createHttpClient,
  type HttpClient,
  type HttpError,
  type HttpRequest,
  type ReplySchema,
} from "../../../../packages/http/src/client";

/** Refused settings count as an answer of the service with this status and body. */
const REFUSED_STATUS = 503;
const refusedBody = () => new TextEncoder().encode(JSON.stringify({ code: "INVALID_SERVICE_CONFIG" }));
const refused = () => err<HttpError>({ code: "STATUS", status: REFUSED_STATUS, retryAtMs: none() });

/** Only Fusion receives the service token. Browser cookies stay on the frontend origin. */
async function serviceRequest(
  request: HttpRequest,
  settings: FrontendEnvSource,
): Promise<Result<HttpRequest, HttpError>> {
  try {
    const loaded = settings();
    if (loaded.kind === "error") return refused();
    const config = loaded.value;
    if (config.APP_ENV === undefined) return ok({ ...request, url: new URL(request.url, config.CATALOG_BACKEND_URL) });
    const url = new URL(request.url, config.BACKEND_URL);
    if (url.origin !== config.BACKEND_URL || !url.pathname.startsWith("/api/v1/")) return refused();
    const token = config.APP_ENV === "stage" ? await readServiceToken(config) : ok(config.BACKEND_SERVICE_TOKEN);
    if (token.kind === "error") return refused();
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    headers.set("authorization", "Bearer " + token.value);
    return ok({ ...request, url, headers, redirect: "error", credentials: "omit", cache: "no-store" });
  } catch (cause) {
    // A request that can't be prepared is treated like a service that can't be reached.
    return err({ code: "NETWORK", during: "request", cause });
  }
}

/** The HTTP client for the backend service. Refused settings count as a 503 of the service, and nothing is sent. */
export function serviceClient(fetcher: typeof fetch, settings: FrontendEnvSource = frontendEnv): HttpClient {
  const http = createHttpClient({ fetcher });
  return {
    async send(request) {
      const prepared = await serviceRequest(request, settings);
      if (prepared.kind === "ok") return http.send(prepared.value);
      return prepared.error.code === "STATUS" ? ok({ status: REFUSED_STATUS, bytes: refusedBody() }) : prepared;
    },
    async read(request, schema) {
      const prepared = await serviceRequest(request, settings);
      return prepared.kind === "ok" ? http.read(prepared.value, schema) : prepared;
    },
  };
}

const runtimeSchema: ReplySchema<PublicRuntime> = {
  safeParse(value) {
    const runtime = decodeRuntime(value);
    return runtime.kind === "ok"
      ? { success: true, data: runtime.value }
      : { success: false, error: new Error("Invalid runtime") };
  },
};

/** Read the deployment verified by Fusion. */
export function remoteRuntime(settings: FrontendEnvSource): Promise<Result<PublicRuntime, HttpError>> {
  return serviceClient(fetch, settings).read(
    { url: "/api/v1/runtime", timeoutMs: RUNTIME_UPSTREAM_TIMEOUT_MS, maxBytes: RUNTIME_UPSTREAM_MAX_BYTES },
    runtimeSchema,
  );
}
