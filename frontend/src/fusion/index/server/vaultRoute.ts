import { routeCheckSchema, routeRequestSchema, routeStatusSchema, type RouteStatus } from "@fusion/catalog-contracts";
import { CATALOG_UPSTREAM_TIMEOUT_MS, ROUTE_CHECK_UPSTREAM_MAX_BYTES } from "../../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { readRequestJson } from "../../../net/requestBody";
import { serviceClient } from "../../catalog/service";
import { jsonResponse } from "../../live/server/http";

const reply = (value: RouteStatus) => jsonResponse(value);
const invalid = () => jsonResponse({ code: "INVALID_QUERY" }, 400);
const unavailable = () => reply({ status: "retry", reason: "RPC_FAILURE" });

/** The Next route owns the operation. A browser supplies only the deployment and selected token. */
export function createVaultRoute(
  operation: "route-check" | "route-register",
  settings: FrontendEnvSource = frontendEnv,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const loaded = settings();
    if (loaded.kind === "error") return unavailable();
    const { PUBLIC_APP_ORIGIN, APP_ENV } = loaded.value;
    const write = operation === "route-register";
    const origin = request.headers.get("origin");
    if (
      request.headers.get("sec-fetch-site") === "cross-site" ||
      ((write || origin !== null) && origin !== PUBLIC_APP_ORIGIN)
    )
      return jsonResponse({ code: "INVALID_ORIGIN" }, 403);
    if (write && APP_ENV === undefined) return reply({ status: "unavailable", reason: "REGISTRATION_DISABLED" });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return invalid();
    const input = await readRequestJson(request, ROUTE_CHECK_UPSTREAM_MAX_BYTES);
    if (input.kind === "error") return invalid();
    const parsed = (write ? routeRequestSchema : routeCheckSchema).safeParse(input.value);
    if (!parsed.success || /^0x0+$/.test(parsed.data.token)) return invalid();

    // Keep the readOnly marker through both hops. A legacy strict check handler must reject this request.
    const status = await serviceClient(fetch, () => loaded).read(
      {
        url: "/api/v1/assets/" + operation,
        method: "POST",
        headers: { "content-type": "application/json", ...(write && { origin: PUBLIC_APP_ORIGIN }) },
        body: JSON.stringify(parsed.data),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        timeoutMs: CATALOG_UPSTREAM_TIMEOUT_MS,
        maxBytes: ROUTE_CHECK_UPSTREAM_MAX_BYTES,
        signal: request.signal,
      },
      routeStatusSchema,
    );
    if (status.kind === "ok") return reply(status.value);
    if (write && status.error.code === "STATUS" && status.error.status === 404)
      return reply({ status: "unavailable", reason: "REGISTRATION_DISABLED" });
    return unavailable();
  };
}
