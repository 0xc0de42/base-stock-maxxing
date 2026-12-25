"use client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { CatalogQuery } from "@fusion/catalog-contracts";
import { catalogQueryKey, createCatalogClient } from "./snapshot-client";
import { startCatalogRefresh, CATALOG_REFRESH_INTERVAL_MS } from "./refresh-scheduler";
import { createCatalogStore, type CatalogDataValue } from "./snapshot-store";

/** scopeKey may contain wallet/network identity; old scope responses cannot update a new view. */
export function useCatalog(
  query: CatalogQuery,
  scopeKey = "",
  refreshIntervalMs = CATALOG_REFRESH_INTERVAL_MS,
): CatalogDataValue {
  const key = catalogQueryKey(query);
  const store = useMemo(() => createCatalogStore(createCatalogClient()), [key, scopeKey]);
  useEffect(() => {
    store.setQuery(query, scopeKey);
    return () => store.dispose();
  }, [store, key, scopeKey]);
  useEffect(
    () =>
      startCatalogRefresh(
        store.poll,
        {
          visible: () => document.visibilityState === "visible",
          schedule(callback, delayMs) {
            const timer = window.setTimeout(callback, delayMs);
            return () => window.clearTimeout(timer);
          },
          onVisibilityChange(callback) {
            document.addEventListener("visibilitychange", callback);
            return () => document.removeEventListener("visibilitychange", callback);
          },
        },
        refreshIntervalMs,
      ),
    [store, refreshIntervalMs],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
