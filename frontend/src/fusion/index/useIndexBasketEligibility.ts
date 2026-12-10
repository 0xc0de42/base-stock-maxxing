"use client";
import { useEffect, useState } from "react";
import type { IndexClient } from "./client";
import type { Address, BlockRef } from "../live/types";
import type { BasketEligibility } from "../live/useBasketEligibility";
import { isRetryableConstituentError } from "../live/constituentAvailability";
import { errorMessage } from "../live/units";

/** Route checks for the original picker, without preparing or funding a launch. */
export function useIndexBasketEligibility(client: IndexClient | undefined, block: BlockRef | undefined, tokens: readonly Address[], refresh = 0) {
  const scope = `${refresh}:${block?.number}:${block?.hash}:${tokens.map(t => t.toLowerCase()).join(",")}`;
  const [state, setState] = useState<{ client?: IndexClient; scope: string; results: Record<string, BasketEligibility> }>({ scope: "", results: {} });
  useEffect(() => {
    let active = true, next = 0;
    const results: Record<string, BasketEligibility> = {};
    setState({ client, scope, results });
    if (!client || !block) return;
    async function worker() {
      while (active && next < tokens.length) {
        const token = tokens[next++];
        let result: BasketEligibility;
        try {
          const { route } = await client!.route(token, block!);
          result = { status: "available", description: route.kind === "v3"
            ? route.fees.length === 2 ? "USDC → WETH → asset · V3" : "USDC → asset · V3"
            : route.pools.length ? `USDC · ${route.pools.length} swap${route.pools.length === 1 ? "" : "s"} · V4` : "USDC" };
        } catch (e) { result = { status: isRetryableConstituentError(e) ? "error" : "unavailable", reason: errorMessage(e) }; }
        if (active) { results[token.toLowerCase()] = result; setState({ client, scope, results: { ...results } }); }
      }
    }
    void Promise.all([worker(), worker()]);
    return () => { active = false; };
  }, [client, scope]);
  return Object.fromEntries(tokens.map(token => [token.toLowerCase(), state.client === client && state.scope === scope
    ? state.results[token.toLowerCase()] ?? { status: "checking" } : { status: "checking" }])) as Record<string, BasketEligibility>;
}
