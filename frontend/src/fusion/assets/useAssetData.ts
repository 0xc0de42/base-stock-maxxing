"use client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AssetLoadQuery, Option } from "@fusion/catalog-contracts";
import { assetQueryKey, createAssetClient } from "./client";
import { createAssetStore, type AssetDataValue } from "./store";

/** None pauses reads until deployment configuration exists. Account changes do not refetch public data. */
export function useAssetData(query: Option<AssetLoadQuery>): AssetDataValue {
  const key = query.kind === "some" ? assetQueryKey(query.value) : "disabled";
  const endpoint = query.kind === "some" && query.value.sort === "provider-trending"
    ? "/api/v1/assets/trending" : "/api/v1/load";
  const store = useMemo(() => createAssetStore(createAssetClient(fetch, endpoint)), [key, endpoint]);
  useEffect(() => {
    if (query.kind === "some") store.setQuery(query.value);
    return () => store.dispose();
  }, [store, key]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
