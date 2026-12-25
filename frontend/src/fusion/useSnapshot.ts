"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MARKET_SNAPSHOT_POLL_MS } from "../config/constants";
import { logger } from "../config/logger";
import type { Address, Backend, Snapshot } from "./core";
/** Disable aggregate reads when unified tables own public data; wallet/detail adapters stay independent. */
export function useFusionSnapshot(backend: Backend, account?: Address, enabled = true) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Each wallet/backend context owns its in-flight load. Superseded loads
  // cannot block the new context or publish its results/errors.
  const refreshScope = useMemo(
    () => ({ active: true, controller: undefined as AbortController | undefined }),
    [backend, account, enabled],
  );
  const refreshScopeRef = useRef(refreshScope);
  refreshScopeRef.current = refreshScope;
  const refresh = useCallback(async () => {
    if (!enabled || !refreshScope.active || refreshScopeRef.current !== refreshScope) return;
    // A receipt-triggered refresh supersedes any poll started before confirmation.
    refreshScope.controller?.abort();
    const controller = new AbortController();
    refreshScope.controller = controller;
    const isCurrent = () => !controller.signal.aborted && refreshScopeRef.current === refreshScope;
    try {
      const next = await backend.load(account, controller.signal);
      if (!isCurrent()) return;
      setSnap(next);
      setLoadError(false);
    } catch (error) {
      if (!isCurrent()) return;
      logger.error("snapshot.read.failed", { error });
      setLoadError(true);
    } finally {
      if (refreshScope.controller === controller) refreshScope.controller = undefined;
    }
  }, [backend, account, refreshScope, enabled]);
  useEffect(() => {
    if (!enabled) {
      setSnap(null);
      setLoadError(false);
      return;
    }
    refreshScope.active = true;
    void refresh();
    const timer = setInterval(() => {
      if (!refreshScope.controller) void refresh();
    }, MARKET_SNAPSHOT_POLL_MS);
    return () => {
      refreshScope.active = false;
      refreshScope.controller?.abort();
      clearInterval(timer);
    };
  }, [refresh, refreshScope, enabled]);
  return { snap: enabled ? snap : null, loadError: enabled && loadError, refresh };
}
