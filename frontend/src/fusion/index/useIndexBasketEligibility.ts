"use client";
import { useEffect, useState } from "react";
import { logger } from "../../config/logger";
import type { IndexClient } from "./client";
import type { Address, BlockRef } from "../live/types";
import { checkIndexBasketEligibility, type BasketEligibility } from "./basketEligibility";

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
    const checkNext = () => {
      if (!active || next >= tokens.length) return;
      const token = tokens[next++];
      const finish = (result: BasketEligibility) => {
        if (!active) return;
        results[token.toLowerCase()] = result;
        setState({ client, scope, results: { ...results } });
        checkNext();
      };
      checkIndexBasketEligibility({ client, block, token, count: tokens.length, signal: controller.signal }).then(
        finish,
        (error: unknown) => {
          // The check answers an expected failure with a result; a throw here is a defect. Surface it, don't hang.
          finish({ status: "error", reason: "Contract read or simulation failed" });
          logger.error("basket.eligibility.defect", { error });
        },
      );
    };
    // Two checks run at a time; each starts the next one when it ends.
    checkNext();
    checkNext();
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
