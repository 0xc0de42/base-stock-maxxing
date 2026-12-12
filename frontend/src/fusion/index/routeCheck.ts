import { routeStatusSchema, type RouteRequest, type RouteStatus } from "@fusion/catalog-contracts";

/** The server accepts an identity only. The client subsequently re-reads the registered route at a canonical block. */
export async function requestVaultRoute(request: RouteRequest, signal: AbortSignal): Promise<RouteStatus> {
  try {
    const response = await fetch("/api/v1/assets/route-check", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(47_000)]), credentials: "omit", redirect: "error", cache: "no-store",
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
  WRONG_DEPLOYMENT: "The active vault changed. Reload the portfolio builder.",
  NOT_ON_FORK: "This token is unavailable at the local Base fork block.",
  NO_LAUNCH: "No verified Clanker launch was found for this asset.",
  UNSUPPORTED_POOL: "This pool or trading hook is unsupported for USDC purchases.",
  INSUFFICIENT_LIQUIDITY: "Insufficient liquidity for a USDC purchase.",
  SALE_FAILED: "The route did not pass the sale back to USDC.",
} satisfies Record<Extract<RouteStatus, { status: "unavailable" }>["reason"], string>;
