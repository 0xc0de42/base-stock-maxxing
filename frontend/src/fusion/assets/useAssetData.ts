"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AssetLoadQuery, AssetRow, AssetSourceHealth, Option } from "@fusion/catalog-contracts";
import type { AssetInfo } from "../core";
import { assetQueryKey, createAssetClient, type AssetClientError } from "./client";
import { createAssetCatalog, type AssetCatalog } from "./catalog";
import { emptyAssetView, type AssetDataValue } from "./store";
import type { LiveMarket } from "../live/types";
import type { LaunchEvent } from "../live/launchReceipt";
import { assetCandidateRegistry, assetPickerQuery, type AssetDeploymentScope, type AssetViewQuery } from "./views";

const disabled = { subscribe: () => () => {}, getSnapshot: () => emptyAssetView };
let current: { key: string; catalog: AssetCatalog } | undefined;

/** Public discovery belongs to the deployment, independently of wallet shell readiness. */
export function reconcileAssetLaunch({ state, evidence }: LaunchEvent) {
  const key = JSON.stringify([8453, evidence.factory.toLowerCase(), evidence.chainId]);
  if (current?.key === key) current.catalog.launch(evidence.share, state);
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

type SelectionRead = { key: string; attempt: number; rows: AssetRow[] } & (
  | { status: "received"; sources: AssetSourceHealth[] }
  | { status: "failed"; error: AssetClientError }
);

/** Exact, cancellable reads are independent of the visible table window. */
function useAssetLookup(query: AssetViewQuery | undefined, addresses: string[]) {
  const scope = query?.scope;
  const executionChainId = query?.executionChainId ?? scope?.chainId;
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([scope?.chainId, scope?.deploymentId, executionChainId, addresses]);
  const [read, setRead] = useState<SelectionRead>();
  useEffect(() => {
    if (!scope || !executionChainId || !addresses.length) return;
    const controller = new AbortController();
    const { client } = session(scope, executionChainId);
    void client.read({ version: 2, kind: "lookup", scope, addresses }, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      if (response.kind === "ok" && response.value.kind === "lookup") {
        const { rows, sources } = response.value;
        setRead({ key, attempt, status: "received", rows, sources });
      } else {
        const error: AssetClientError = response.kind === "error" ? response.error : { code: "INVALID_CONTRACT" };
        setRead(previous => ({ key, attempt, status: "failed", error, rows: previous?.key === key ? previous.rows : [] }));
      }
    });
    return () => controller.abort();
  }, [key, attempt]);
  return { read: read?.key === key ? read : undefined, attempt, retry: () => setAttempt(value => value + 1) };
}

/** Portfolio decoration is optional. Wallet state and transaction amounts always come from the verified market.
 * Ten backing assets plus the portfolio itself require two lookups at the API limit. */
export function usePortfolioAssets(deployment: Option<AssetDeploymentScope>, market: LiveMarket | undefined): ReadonlyMap<string, AssetRow> {
  const request = deployment.kind === "some" && market?.issuanceModel === "deposit"
    ? assetPickerQuery(deployment.value, "all") : undefined;
  const query = request?.kind === "ok" ? request.value : undefined;
  const addresses = market && query ? [...new Set([market.token, ...market.assets].map(token => token.address.toLowerCase()))] : [];
  const first = useAssetLookup(query, addresses.slice(0, 10));
  const last = useAssetLookup(query, addresses.slice(10));
  const rows = [...(first.read?.rows ?? []), ...(last.read?.rows ?? [])];
  return new Map(rows.filter(row => (row.execution.kind === "fork" ? row.execution.chainId : row.identity.chainId) === query?.executionChainId)
    .map(row => [row.identity.address.toLowerCase(), row]));
}

/** Selections render in draft order immediately. A missing row or lookup outage never removes an operator choice. */
export function useSelectedAssets(query: AssetViewQuery, selected: readonly AssetInfo[]) {
  const addresses = [...new Set(selected.map(item => item.address.toLowerCase()))];
  const { read, attempt, retry } = useAssetLookup(query, addresses);
  if (!addresses.length) return { status: "ready" as const, selected };
  if (!read) return { status: "loading" as const, selected };
  const records = assetCandidateRegistry(read.rows, Object.fromEntries(selected.map(item => [item.address.toLowerCase(), item])));
  const hydrated = selected.map(item => records[item.address.toLowerCase()] ?? item);
  if (read.attempt !== attempt) return { status: "loading" as const, selected: hydrated };
  if (read.status === "failed") return { status: read.status, error: read.error, selected: hydrated, retry };

  // Exact lookups can report partial enumeration even when healthy. Only an outage
  // affecting a missing choice warrants another request.
  const found = new Set(read.rows.map(row => row.identity.address.toLowerCase()));
  const missing = selected.filter(item => !found.has(item.address.toLowerCase()));
  const degraded = read.sources.filter(({ source, status }) => status !== "healthy" &&
    missing.some(item => !item.sources?.length || item.sources.includes(source)));
  if (degraded.length) return { status: "partial" as const, selected: hydrated, degraded, retry };
  return { status: "ready" as const, selected: hydrated };
}
