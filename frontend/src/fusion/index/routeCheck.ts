import { routeStatusSchema, type RouteRequest, type RouteStatus } from "@fusion/catalog-contracts";
import { ROUTE_CHECK_TIMEOUT_MS } from "../../config/constants";

/** The server accepts an identity only. The client subsequently re-reads the registered route at a canonical block. */
export async function requestVaultRoute(request: RouteRequest, signal: AbortSignal): Promise<RouteStatus> {
  try {
    const response = await fetch("/api/v1/assets/route-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(ROUTE_CHECK_TIMEOUT_MS)]),
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
    if (response.ok) {
      const status = routeStatusSchema.safeParse(await response.json());
      if (status.success) return status.data;
    }
  } catch {
    return { status: "retry", reason: "RPC_FAILURE" };
  }
  return { status: "retry", reason: "RPC_FAILURE" };
}

export const unavailableReasons = {
  INDEX_UNAVAILABLE: "The Clanker launch index is unavailable.",
  REGISTRATION_DISABLED: "Local route registration is disabled.",
  UNSUPPORTED_CURRENCY: "The launch pool must pair with Base USDC or WETH.",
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
