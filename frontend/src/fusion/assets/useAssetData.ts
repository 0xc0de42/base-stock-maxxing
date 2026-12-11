"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AssetLoadQuery, AssetRow, Option } from "@fusion/catalog-contracts";
import type { AssetInfo } from "../core";
import { assetQueryKey, createAssetClient, type AssetClientError } from "./client";
import { createAssetCatalog, type AssetCatalog } from "./catalog";
import { emptyAssetView, type AssetDataValue } from "./store";
import { assetCandidateRegistry, type AssetViewQuery } from "./views";

const disabled = { subscribe: () => () => {}, getSnapshot: () => emptyAssetView };
let current: { key: string; catalog: AssetCatalog } | undefined;

/** A receipt prompts an early revision check without reordering any visible list. */
export function checkAssetRevisions(factory: string, chainId: number) {
  const key = JSON.stringify([8453, factory.toLowerCase(), chainId]);
  if (current?.key === key) current.catalog.check();
}
function session(scope: AssetLoadQuery["scope"], executionChainId: number) {
  const key = JSON.stringify([scope.chainId, scope.deploymentId, executionChainId]);
  if (!current || current.key !== key) current = { key, catalog: createAssetCatalog(scope, createAssetClient(), executionChainId) };
  return current.catalog;
}

/** No reads on the server or before configuration. The execution chain is local and never sent as a filter. */
export function useAssetData(query: Option<AssetViewQuery>): AssetDataValue {
  const key = query.kind === "some" ? assetQueryKey(query.value) : "disabled";
  const execution = query.kind === "some" ? query.value.executionChainId ?? query.value.scope.chainId : 0;
  const binding = useMemo(() => {
    if (query.kind === "none" || typeof window === "undefined") return disabled;
    const { scope, view, filters, sort } = query.value;
    const request = { scope, view, filters, sort };
    const catalog = session(scope, execution);
    return {
      subscribe: (listener: () => void) => catalog.subscribe(request, listener),
      getSnapshot: () => catalog.getSnapshot(request),
    };
  }, [key, execution]);
  return useSyncExternalStore(binding.subscribe, binding.getSnapshot, disabled.getSnapshot);
}

type SelectionRead =
  | { key: string; status: "ready"; rows: AssetRow[] }
  | { key: string; status: "failed"; error: AssetClientError };

/** Selections render in draft order immediately. A missing row or lookup outage never removes an operator choice. */
export function useSelectedAssets(query: AssetViewQuery, selected: readonly AssetInfo[]) {
  const { scope, executionChainId = scope.chainId } = query;
  const addresses = [...new Set(selected.map(item => item.address.toLowerCase()))];
  const key = JSON.stringify([scope.chainId, scope.deploymentId, executionChainId, addresses]);
  const [read, setRead] = useState<SelectionRead>();
  useEffect(() => {
    if (!addresses.length) return;
    const controller = new AbortController();
    const { client } = session(scope, executionChainId);
    void client.read({ version: 2, kind: "lookup", scope, addresses }, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      if (response.kind === "ok" && response.value.kind === "lookup") setRead({ key, status: "ready", rows: response.value.rows });
      else setRead({ key, status: "failed", error: response.kind === "error" ? response.error : { code: "INVALID_CONTRACT" } });
    });
    return () => controller.abort();
  }, [key]);
  if (!addresses.length) return { status: "ready" as const, selected };
  if (!read || read.key !== key) return { status: "loading" as const, selected };
  if (read.status === "failed") return { status: read.status, error: read.error, selected };
  const records = assetCandidateRegistry(read.rows, Object.fromEntries(selected.map(item => [item.address.toLowerCase(), item])));
  return { status: read.status, selected: selected.map(item => records[item.address.toLowerCase()] ?? item) };
}
