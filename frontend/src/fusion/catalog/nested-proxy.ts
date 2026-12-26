import {
  ASSET_UPSTREAM_MAX_BYTES,
  CATALOG_REQUEST_MAX_BYTES,
  CATALOG_UPSTREAM_TIMEOUT_MS,
} from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { readRequestJson } from "../../net/requestBody";
import type { HttpRequest } from "../../../../packages/http/src/client";
import { serviceClient } from "./service";
import {
  nestedActionSchema,
  nestedCatalogRequestSchema,
  nestedCatalogResponseSchema,
  decodeNestedResult,
} from "@fusion/catalog-contracts";

function reply(body: unknown, status: number) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Allow only wallet-independent reads and typed vault previews. Never forward browser credentials. */
export async function proxyNested(
  request: Request,
  operation: string,
  fetcher: typeof fetch = fetch,
  settings: FrontendEnvSource = frontendEnv,
) {
  const invalid = () => reply({ code: "INVALID_QUERY" }, 400);
  const unavailable = () => reply({ code: "UNAVAILABLE" }, 503);
  if (operation !== "simulate" && operation !== "catalog") return reply({ code: "NOT_FOUND" }, 404);
  if (
    request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return invalid();
  const input = await readRequestJson(request, CATALOG_REQUEST_MAX_BYTES);
  if (input.kind === "error") return invalid();
  const schema = operation === "simulate" ? nestedActionSchema : nestedCatalogRequestSchema;
  const parsed = schema.safeParse(input.value);
  if (!parsed.success) return invalid();
  const http = serviceClient(fetcher, settings);
  const upstream: HttpRequest = {
    url: "/api/v1/nested/" + operation,
    method: "POST",
    body: JSON.stringify(parsed.data),
    headers: { "content-type": "application/json" },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    timeoutMs: CATALOG_UPSTREAM_TIMEOUT_MS,
    maxBytes: ASSET_UPSTREAM_MAX_BYTES,
    signal: request.signal,
  };
  if ("sender" in parsed.data) {
    const action = parsed.data;
    // A reply that doesn't belong to the action becomes the simulation's own error, so every JSON value is accepted.
    const simulation = await http.read(upstream, {
      safeParse: (value) => ({ success: true, data: decodeNestedResult(action, value) }),
    });
    return simulation.kind === "ok" ? reply(simulation.value, 200) : unavailable();
  }
  const page = await http.read(upstream, nestedCatalogResponseSchema);
  if (page.kind === "error") {
    const expired = page.error.code === "STATUS" && page.error.status === 409;
    return expired ? reply({ code: "STALE_CURSOR" }, 409) : unavailable();
  }
  if (JSON.stringify(page.value.request) !== JSON.stringify(parsed.data)) return unavailable();
  return reply(page.value, 200);
}
