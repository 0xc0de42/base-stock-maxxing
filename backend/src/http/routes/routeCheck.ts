import type { IncomingMessage, ServerResponse } from "node:http";
import { routeRequestSchema, type RouteStatus } from "@fusion/catalog-contracts";
import type { IndexedCatalog } from "../../catalog/runtime";
import { parseJson } from "../../decode";
import { sendJson } from "../reply";

/** POST /api/v1/assets/route-check: a same-site JSON request for one route's status. */
export async function serveRouteCheck(
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer,
  index: IndexedCatalog | undefined,
): Promise<void> {
  const input = parseJson(body.toString("utf8"));
  const decoded = routeRequestSchema.safeParse(input.kind === "some" ? input.value : undefined);
  const valid =
    decoded.success &&
    request.headers["content-type"]?.startsWith("application/json") &&
    request.headers["sec-fetch-site"] !== "cross-site";
  if (!valid) return sendJson(response, 400, { code: "INVALID_QUERY" });
  const status: RouteStatus = index
    ? await index.check(decoded.data)
    : { status: "unavailable", reason: "INDEX_UNAVAILABLE" };
  sendJson(response, 200, status);
}
