import { ok, type Option, type Result } from "@fusion/catalog-contracts";
import type { PublicRuntime } from "../../../../packages/fusion-read/src/publicRuntime";
import type { IndexedCatalog } from "../../catalog/runtime";
import type { UnexpectedError } from "../../startup";

const CATALOG_PROTOCOL_VERSION = 1;

/** GET /api/v1/runtime: the verified public runtime, or 503 while the fork is unverified. */
export async function runtimeResponse(
  runtime: () => Promise<Result<Option<PublicRuntime>, UnexpectedError>>,
): Promise<Result<Response, UnexpectedError>> {
  const verified = await runtime();
  if (verified.kind === "error") return verified;
  if (verified.value.kind === "none") return ok(Response.json({ code: "FORK_UNAVAILABLE" }, { status: 503 }));
  return ok(Response.json(verified.value.value));
}

/**
 * GET /api/v1/health. Readiness rechecks the fork. With indexing enabled the
 * body also reports launch-index coverage and the latest route checks.
 */
export async function healthResponse(
  ready: (() => Promise<Result<boolean, UnexpectedError>>) | undefined,
  index: IndexedCatalog | undefined,
): Promise<Result<Response, UnexpectedError>> {
  const readiness = ready ? await ready() : ok(true);
  if (readiness.kind === "error") return readiness;
  if (!readiness.value) return ok(Response.json({ status: "unavailable", code: "FORK_UNAVAILABLE" }, { status: 503 }));
  const coverage = index?.reader.status();
  const routes = index?.routeCandidates?.();
  const body = {
    status: "ok",
    catalogProtocolVersion: CATALOG_PROTOCOL_VERSION,
    ...(routes && { recentRouteChecks: { block: routes.block, successfulCandidates: routes.addresses.length } }),
    ...(coverage && { clankerIndex: coverage.kind === "ok" ? coverage.value : { error: coverage.error.code } }),
  };
  return ok(Response.json(body));
}
