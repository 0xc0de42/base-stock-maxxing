"use client";
import { useEffect, useRef, useState } from "react";
import type { AssetRow } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import type { IndexClient } from "./client";
import type { Address, BlockRef } from "../live/types";
import { checkIndexBasketEligibility, type BasketEligibility, type Eligibility } from "./basketEligibility";
import { selectBasketAsset } from "./routeSelection";

interface Selection {
  controller: AbortController;
  block: BlockRef;
  count: number;
  result: Promise<Eligibility>;
}

function defect(error: unknown): Eligibility {
  logger.error("basket.eligibility.defect", { error });
  return { status: "error", reason: "Contract read or simulation failed" };
}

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
  const selections = useRef(new Map<string, Selection>());
  useEffect(() => {
    const active = selections.current;
    return () => {
      for (const selection of active.values()) selection.controller.abort();
      active.clear();
    };
  }, [client]);

  const deselect = (token: Address) => {
    const key = token.toLowerCase();
    selections.current.get(key)?.controller.abort();
    selections.current.delete(key);
  };

  // Start only from a picker event. The read effect below can join an in-flight result, never start one.
  const select = (token: Address, row: AssetRow) => {
    const key = token.toLowerCase();
    if (!client || !block || selections.current.has(key) || row.classification !== "token") return;
    const controller = new AbortController();
    const count = tokens.length + 1;
    const result = selectBasketAsset({ client, block, token, count, signal: controller.signal }, row)
      .finally(() => {
        if (selections.current.get(key)?.controller === controller) selections.current.delete(key);
      })
      .catch(defect);
    selections.current.set(key, { controller, block, count, result });
  };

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
      const read = () =>
        checkIndexBasketEligibility({ client, block, token, count: tokens.length, signal: controller.signal });
      const selection = selections.current.get(token.toLowerCase());
      const result = selection
        ? selection.result.then((checked) =>
            active &&
            (selection.block.number !== block.number ||
              selection.block.hash !== block.hash ||
              selection.count !== tokens.length)
              ? read()
              : checked,
          )
        : read();
      result.then(finish, (error: unknown) => finish(defect(error)));
    };
    // Two checks run at a time; each starts the next one when it ends.
    checkNext();
    checkNext();
    return () => {
      active = false;
      controller.abort();
    };
  }, [client, scope]);
  const results: Record<string, BasketEligibility> = {};
  for (const token of tokens) {
    const key = token.toLowerCase();
    const result = state.client === client && state.scope === scope ? state.results[key] : undefined;
    results[key] = result ?? { status: "checking" };
  }
  return { results, select, deselect };
}
