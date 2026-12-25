import { serviceOrigin, serviceFetch } from "../../../../../src/fusion/catalog/service";
import { routeRequestSchema, routeStatusSchema, type RouteStatus } from "@fusion/catalog-contracts";
import { readJson } from "../../../../../src/fusion/catalog/load-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (value: RouteStatus) => Response.json(value, { headers: { "cache-control": "no-store" } });

export async function POST(request: Request) {
  if (
    !request.headers.get("content-type")?.startsWith("application/json") ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
  const input = routeRequestSchema.safeParse(await readJson(request, 1024).catch(() => undefined));
  if (!input.success) return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
  try {
    const base = serviceOrigin();
    const upstream = await serviceFetch(fetch, new URL("/api/v1/assets/route-check", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input.data),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
    });
    const result = routeStatusSchema.safeParse(await readJson(upstream, 1024));
    if (upstream.ok && result.success) return reply(result.data);
  } catch {
    return reply({ status: "retry", reason: "RPC_FAILURE" });
  }
  return reply({ status: "retry", reason: "RPC_FAILURE" });
}
