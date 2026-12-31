"use client";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { AssetRow } from "@fusion/catalog-contracts";
import { emptyHoldings, type AssetHoldingsValue } from "../assets/holdings";
import { assetSession, listedHoldings } from "../assets/useAssetData";
import { assetPickerQuery, type AssetDeploymentScope } from "../assets/views";
import { rowImage } from "../assetTable/cells";

const disabled = { subscribe: () => () => {}, getSnapshot: () => emptyHoldings, want: () => {} };

/** Names and images of what the listed markets hold, loaded before a market opens so that its details show at once.
 * A device without hover never opens the others, so it loads only the open one's. */
export function useHoldings(
  deployment: AssetDeploymentScope,
  rows: readonly AssetRow[],
  open: string | undefined,
): AssetHoldingsValue {
  const request = assetPickerQuery(deployment, "all");
  const query = request.kind === "ok" ? request.value : undefined;
  const session = query && JSON.stringify([query.scope, query.executionChainId]);
  const holdings = useMemo(() => {
    if (!query || typeof window === "undefined") return disabled;
    const { scope, executionChainId } = query;
    const shared = assetSession(scope, executionChainId ?? scope.chainId).holdings;
    return { ...shared, want: (addresses: readonly string[]) => shared.want(scope, addresses) };
  }, [session]);
  const value = useSyncExternalStore(holdings.subscribe, holdings.getSnapshot, disabled.getSnapshot);

  const opened = rows.filter((row) => row.identity.address === open).flatMap(listedHoldings);
  const listed = [...new Set(rows.flatMap(listedHoldings))];
  const key = JSON.stringify([opened, listed]);
  useEffect(() => {
    holdings.want(window.matchMedia("(any-hover: hover)").matches ? [...opened, ...listed] : opened);
  }, [holdings, key]);

  // Kept for as long as the list is shown, so the browser holds each decoded image and paints it with the details.
  const images = useRef(new Map<string, HTMLImageElement>());
  useEffect(() => {
    for (const row of value.rows.values()) {
      const src = rowImage(row);
      if (src.kind === "none" || images.current.has(src.value)) continue;
      const image = new Image();
      image.referrerPolicy = "no-referrer";
      image.src = src.value;
      images.current.set(src.value, image);
    }
  }, [value.rows]);
  return value;
}
