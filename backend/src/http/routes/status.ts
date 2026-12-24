import type { PublicRuntime } from "../../../../packages/fusion-read/src/publicRuntime";
import type { IndexedCatalog } from "../../catalog/runtime";

const CATALOG_PROTOCOL_VERSION = 1;

/** GET /api/v1/runtime: the verified public runtime, or 503 while the fork is unverified. */
export async function runtimeResponse(runtime: () => Promise<PublicRuntime | undefined>): Promise<Response> {
  const verified = await runtime();
  return verified ? Response.json(verified) : Response.json({ code: "FORK_UNAVAILABLE" }, { status: 503 });
}

/**
 * GET /api/v1/health. Readiness rechecks the fork. With indexing enabled the
 * body also reports launch-index coverage and the latest route checks.
 */
export async function healthResponse(
  ready: (() => Promise<boolean>) | undefined,
  index: IndexedCatalog | undefined,
): Promise<Response> {
  if (ready && !(await ready()))
    return Response.json({ status: "unavailable", code: "FORK_UNAVAILABLE" }, { status: 503 });
  const coverage = index?.reader.status();
  const routes = index?.routeCandidates?.();
  return Response.json({
    status: "ok",
    catalogProtocolVersion: CATALOG_PROTOCOL_VERSION,
    ...(routes && { recentRouteChecks: { block: routes.block, successfulCandidates: routes.addresses.length } }),
    ...(coverage && { clankerIndex: coverage.kind === "ok" ? coverage.value : { error: coverage.error.code } }),
  });
}
