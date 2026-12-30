import { routeStatusSchema, type RouteCheck, type RouteRequest, type RouteStatus } from "@fusion/catalog-contracts";
import { createHttpClient } from "../../../../packages/http/src/client";
import { ROUTE_CHECK_MAX_BYTES, ROUTE_CHECK_TIMEOUT_MS } from "../../config/constants";

/** An older server's strict identity schema rejects the extra marker before any submission. */
export function requestVaultRoute(request: RouteRequest, signal: AbortSignal): Promise<RouteStatus> {
  return postRoute("route-check", { ...request, readOnly: true }, signal);
}

async function postRoute(operation: "route-check", request: RouteCheck, signal: AbortSignal): Promise<RouteStatus> {
  const status = await createHttpClient({ fetcher: fetch }).read(
    {
      url: "/api/v1/assets/" + operation,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
      maxBytes: ROUTE_CHECK_MAX_BYTES,
      signal,
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
    },
    routeStatusSchema,
  );
  return status.kind === "ok" ? status.value : { status: "retry", reason: "RPC_FAILURE" };
}

export const unavailableReasons = {
  INDEX_UNAVAILABLE: "The Clanker launch index is unavailable.",
  REGISTRATION_DISABLED: "Local route registration is disabled.",
  UNSUPPORTED_CURRENCY: "The launch token needs a supported USDC, WETH or native ETH pair on Base.",
  UNSUPPORTED_HOOK: "The launch pool uses an unsupported trading hook.",
  WRONG_DEPLOYMENT: "The active vault changed. Reload the portfolio builder.",
  NOT_ON_FORK: "This token is unavailable at the local Base fork block.",
  NO_LAUNCH: "No verified Clanker launch was found for this asset.",
  UNSUPPORTED_POOL: "This pool or trading hook is unsupported for USDC purchases.",
  INSUFFICIENT_LIQUIDITY: "Insufficient liquidity for a USDC purchase.",
  SALE_FAILED: "The route did not pass the sale back to USDC.",
} satisfies Record<Extract<RouteStatus, { status: "unavailable" }>["reason"], string>;

export const retryReasons = {
  INDEXING: "The Clanker launch index is still catching up. Check again shortly.",
  RPC_FAILURE: "The route could not be checked. Try again shortly.",
  BLOCK_REPLACED: "The local block changed. Refresh eligibility.",
  BUSY: "The route verifier is busy. Try again shortly.",
} satisfies Record<Extract<RouteStatus, { status: "retry" }>["reason"], string>;
