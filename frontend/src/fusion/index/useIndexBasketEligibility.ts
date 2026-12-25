"use client";
import { useEffect, useState } from "react";
import type { IndexClient } from "./client";
import type { Address, BlockRef } from "../live/types";
import type { BasketEligibility } from "../live/useBasketEligibility";
import { checkIndexBasketEligibility } from "./basketEligibility";

/** Limit concurrent picker checks and discard responses for stale selections. */
export function useIndexBasketEligibility(
  client: IndexClient | undefined,
  block: BlockRef | undefined,
  tokens: readonly Address[],
  refresh = 0,
) {
  const scope = `${refresh}:${block?.number}:${block?.hash}:${tokens.map((t) => t.toLowerCase()).join(",")}`;
  const [state, setState] = useState<{
    client?: IndexClient;
    scope: string;
    results: Record<string, BasketEligibility>;
  }>({ scope: "", results: {} });
  useEffect(() => {
    let active = true,
      next = 0;
    const results: Record<string, BasketEligibility> = {};
    setState({ client, scope, results });
    if (!client || !block) return;
    const controller = new AbortController();
    const worker = async (client: IndexClient, block: BlockRef) => {
      while (active && next < tokens.length) {
        const token = tokens[next++];
        const result = await checkIndexBasketEligibility(client, block, token, tokens.length, controller.signal);
        if (active) {
          results[token.toLowerCase()] = result;
          setState({ client, scope, results: { ...results } });
        }
      }
    };
    void Promise.all([worker(client, block), worker(client, block)]);
    return () => {
      active = false;
      controller.abort();
    };
  }, [client, scope]);
  return Object.fromEntries(
    tokens.map((token) => [
      token.toLowerCase(),
      state.client === client && state.scope === scope
        ? (state.results[token.toLowerCase()] ?? { status: "checking" })
        : { status: "checking" },
    ]),
  ) as Record<string, BasketEligibility>;
}
