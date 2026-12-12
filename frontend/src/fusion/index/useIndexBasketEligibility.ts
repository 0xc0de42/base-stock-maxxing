"use client";
import { useEffect, useState } from "react";
import type { IndexClient } from "./client";
import type { Address, BlockRef } from "../live/types";
import type { BasketEligibility } from "../live/useBasketEligibility";
import { isRetryableConstituentError } from "../live/constituentAvailability";
import { UnregisteredVaultAsset } from "../../../../packages/fusion-read/src/vaultRoutes";
import { requestVaultRoute, unavailableReasons } from "./routeCheck";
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
    const controller = new AbortController();
    const worker = async (client: IndexClient, block: BlockRef) => {
      while (active && next < tokens.length) {
        const token = tokens[next++];
        let result: BasketEligibility;
        try {
          let resolved;
          try {
            resolved = await client.route(token, block);
          } catch (failure) {
            const { manifest } = client;
            if (!(failure instanceof UnregisteredVaultAsset) || manifest.executionVersion !== 5 ||
                manifest.routePolicyVersion !== 1) throw failure;
            if (manifest.previousVaultDeployments?.length || manifest.previousIndexDeployment) {
              const earlier = [manifest.previousIndexDeployment, ...manifest.previousVaultDeployments ?? []];
              if (await client.isPreviousPortfolio(token, block, earlier.flatMap(item => item ? [item.contracts.factory] : [])))
                throw new Error("This portfolio belongs to an earlier factory and cannot be nested here.");
            }
            const status = await requestVaultRoute({ chainId: 31337, factory: manifest.contracts.factory,
              executor: manifest.contracts.executor, token }, controller.signal);
            if (!active) return;
            if (status.status !== "ready") {
              results[token.toLowerCase()] = status.status === "retry"
                ? { status: "error", reason: status.reason }
                : { status: "unavailable", reason: unavailableReasons[status.reason] };
              setState({ client, scope, results: { ...results } });
              continue;
            }
            const current = await client.block();
            if (current.number < status.block || (await client.provider.getBlock(status.block))?.hash !== status.hash)
              throw new Error("The route confirmation changed. Refresh eligibility.");
            resolved = await client.route(token, current);
          }
          const { route } = resolved;
          switch (route.kind) {
            case "v3": result = { status: "available", description: route.fees.length === 2 ? "USDC → WETH → asset · V3" : "USDC → asset · V3" }; break;
            case "v4": result = { status: "available", description: route.pools.length ? `USDC · ${route.pools.length} swap${route.pools.length === 1 ? "" : "s"} · V4` : "USDC" }; break;
            case "aerodrome": result = { status: "available", description: "USDC → stock · Aerodrome" }; break;
            case "index": result = { status: "available", description: "USDC → index shares" }; break;
          }
        } catch (e) { result = { status: isRetryableConstituentError(e) ? "error" : "unavailable", reason: errorMessage(e) }; }
        if (active) { results[token.toLowerCase()] = result; setState({ client, scope, results: { ...results } }); }
      }
    }
    void Promise.all([worker(client, block), worker(client, block)]);
    return () => { active = false; controller.abort(); };
  }, [client, scope]);
  return Object.fromEntries(tokens.map(token => [token.toLowerCase(), state.client === client && state.scope === scope
    ? state.results[token.toLowerCase()] ?? { status: "checking" } : { status: "checking" }])) as Record<string, BasketEligibility>;
}
