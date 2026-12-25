import { CATALOG_UPSTREAM_TIMEOUT_MS, ROUTE_CHECK_UPSTREAM_MAX_BYTES } from "../../../../../src/config/constants";
import { serviceClient } from "../../../../../src/fusion/catalog/service";
import { readRequestJson } from "../../../../../src/net/requestBody";
import { routeRequestSchema, routeStatusSchema, type RouteStatus } from "@fusion/catalog-contracts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (value: RouteStatus) => Response.json(value, { headers: { "cache-control": "no-store" } });
const invalid = () => Response.json({ code: "INVALID_QUERY" }, { status: 400 });

export async function POST(request: Request) {
  if (
    !request.headers.get("content-type")?.startsWith("application/json") ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return invalid();
  const input = await readRequestJson(request, ROUTE_CHECK_UPSTREAM_MAX_BYTES);
  if (input.kind === "error") return invalid();
  const check = routeRequestSchema.safeParse(input.value);
  if (!check.success) return invalid();
  const status = await serviceClient(fetch).read(
    {
      url: "/api/v1/assets/route-check",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(check.data),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      timeoutMs: CATALOG_UPSTREAM_TIMEOUT_MS,
      maxBytes: ROUTE_CHECK_UPSTREAM_MAX_BYTES,
      signal: request.signal,
    },
    routeStatusSchema,
  );
  return reply(status.kind === "ok" ? status.value : { status: "retry", reason: "RPC_FAILURE" });
}
