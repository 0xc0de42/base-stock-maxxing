"use client";
import { useEffect, useState } from "react";
import type { AssetRow } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import { useAssetLookup } from "../assets/useAssetData";
import type { AssetViewQuery } from "../assets/views";
import type { Address, BlockRef } from "../live/types";
import { checkIndexBasketEligibility, type BasketEligibility } from "./basketEligibility";
import type { IndexClient } from "./client";

function current(row: AssetRow, block: BlockRef | undefined) {
  const caps = row.capabilities;
  return (
    row.classification === "fusion-portfolio" ||
    (caps.status === "verified" &&
      caps.funding &&
      caps.redemption &&
      // The picker accepts the backend's registered path immediately. The
      // launch quote binds it to the execution block at review.
      (caps.clankerRoute !== undefined ||
        !block ||
        (caps.block.number === String(block.number) && caps.block.hash.toLowerCase() === block.hash.toLowerCase())))
  );
}

/** Ready token rows need no interaction with the wallet. Only nested shares
 * and legacy deployments still require basket-specific admission here. */
export function useIndexBasketEligibility(
  client: IndexClient,
  block: BlockRef | undefined,
  tokens: readonly Address[],
  rows: readonly AssetRow[],
  query: AssetViewQuery | undefined,
  refresh: number,
) {
  const indexed = "routePolicyVersion" in client.manifest && client.manifest.routePolicyVersion !== undefined;
  const visible = new Map(
    rows.filter((row) => current(row, block)).map((row) => [row.identity.address.toLowerCase(), row]),
  );
  const missing = indexed ? tokens.map((token) => token.toLowerCase()).filter((key) => !visible.has(key)) : [];
  const { read } = useAssetLookup(query, missing, JSON.stringify([block?.hash, refresh]));
  if (read?.status === "received")
    for (const row of read.rows) if (current(row, block)) visible.set(row.identity.address.toLowerCase(), row);
  const children = tokens.filter(
    (token) => !indexed || visible.get(token.toLowerCase())?.classification === "fusion-portfolio",
  );
  const scope = JSON.stringify([refresh, block?.number, block?.hash, tokens.length, children]);
  const [state, setState] = useState<{
    client: IndexClient;
    scope: string;
    results: Record<string, BasketEligibility>;
  }>();
  useEffect(() => {
    if (!block || !children.length) return;
    const controller = new AbortController();
    const results: Record<string, BasketEligibility> = {};
    let next = 0;
    async function drain(at: BlockRef) {
      while (next < children.length && !controller.signal.aborted) {
        const token = children[next++];
        const result = await checkIndexBasketEligibility({
          client,
          block: at,
          token,
          count: tokens.length,
          signal: controller.signal,
        }).catch((error: unknown) => {
          logger.error("basket.eligibility.defect", { error });
          return { status: "error", reason: "Contract read or simulation failed" } as const;
        });
        if (controller.signal.aborted) return;
        results[token.toLowerCase()] = result;
        setState({ client, scope, results: { ...results } });
      }
    }
    Promise.all([drain(block), drain(block)]).catch((error: unknown) =>
      logger.error("basket.admission.defect", { error }),
    );
    return () => controller.abort();
  }, [client, scope]);
  const results: Record<string, BasketEligibility> = {};
  const clankerTokens: string[] = [];
  for (const token of tokens) {
    const key = token.toLowerCase();
    const row = visible.get(key);
    if (!indexed || row?.classification === "fusion-portfolio") {
      results[key] = (state?.client === client && state.scope === scope ? state.results[key] : undefined) ?? {
        status: "checking",
      };
    } else if (row) {
      if (row.capabilities.status === "verified" && row.capabilities.clankerRoute) clankerTokens.push(key);
      results[key] = { status: "available", description: row.metadata.symbol };
    } else if (query && !read) {
      results[key] = { status: "checking" };
    } else {
      results[key] = { status: "stale" };
    }
  }
  return { results, clankerTokens };
}
