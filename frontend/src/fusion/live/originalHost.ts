import { reconcileActivity } from "./activity";
import type { Backend } from "../core";
import type { LiveBackend } from "./backend";

/** The original form uses demo-era USD calculations. Keep verified token
 * amounts in their native units until the corresponding UI supports them. */
export function originalHost(backend: LiveBackend, scope: string): Backend {
  const unavailable = (): never => { throw new Error("Live transaction preparation is unavailable for this control."); };
  return {
    mode: "live",
    async load(account, signal) {
      const live = await backend.load(account, signal);
      signal?.throwIfAborted();
      if (live.account) await reconcileActivity(backend, live.chainId, live.factory, live.account);
      return {
        mode: "live", live, scope, now: live.block.timestamp,
        factory: { address: live.factory, usd: live.quote.address, maxSupply: BigInt(backend.manifest.maxSupply),
          minimumLiquidity: 0n, identityReady: false, candidates: [] },
        assets: {}, indexes: [], user: null, dividendsLive: false, routerReady: false,
      };
    },
    mineSalt: unavailable, predictToken: unavailable, mint: unavailable, redeem: unavailable,
    poolTrade: unavailable, claim: unavailable, observe: unavailable, accumulate: unavailable,
    retire: unavailable, forward: unavailable, dispatch: unavailable, create: unavailable,
  };
}
