import { CATALOG_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { serviceFetch } from "./service";
import {
  nestedActionSchema,
  nestedCatalogRequestSchema,
  nestedCatalogResponseSchema,
  decodeNestedResult,
} from "@fusion/catalog-contracts";
import { readJson } from "./load-proxy";

function reply(body: unknown, status: number) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Allow only wallet-independent reads and typed V6 previews. Never forward browser credentials. */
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
  let input: unknown;
  try {
    input = await readJson(request, 16_384);
  } catch {
    return invalid();
  }
  const schema = operation === "simulate" ? nestedActionSchema : nestedCatalogRequestSchema;
  const parsed = schema.safeParse(input);
  if (!parsed.success) return invalid();
  try {
    const options: RequestInit = {
      method: "POST",
      body: JSON.stringify(parsed.data),
      headers: { "content-type": "application/json" },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(CATALOG_UPSTREAM_TIMEOUT_MS)]),
    };
    const upstream = await serviceFetch(fetcher, "/api/v1/nested/" + operation, options, settings);
    if (operation === "catalog" && upstream.status === 409) return reply({ code: "STALE_CURSOR" }, 409);
    if (!upstream.ok) return unavailable();
    const result = await readJson(upstream, 8_000_000);
    if ("sender" in parsed.data) return reply(decodeNestedResult(parsed.data, result), 200);
    const decoded = nestedCatalogResponseSchema.safeParse(result);
    if (!decoded.success || JSON.stringify(decoded.data.request) !== JSON.stringify(parsed.data)) return unavailable();
    return reply(decoded.data, 200);
  } catch {
    return unavailable();
  }
}
