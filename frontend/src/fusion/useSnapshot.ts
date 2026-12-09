"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address, Backend, Snapshot } from "./core";
export function useFusionSnapshot(backend: Backend, account?: Address) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Each wallet/backend context owns its in-flight load. Superseded loads
  // cannot block the new context or publish its results/errors.
  const refreshScope = useMemo(
    () => ({ backend, account, inFlight: false, active: true, version: 0 }),
    [backend, account],
  );
  const refreshScopeRef = useRef(refreshScope);
  refreshScopeRef.current = refreshScope;
  const refresh = useCallback(async () => {
    if (!refreshScope.active || refreshScopeRef.current !== refreshScope) return;
    // A receipt-triggered refresh supersedes any poll started before confirmation.
    const version = ++refreshScope.version;
    const isCurrent = () => refreshScope.active && refreshScopeRef.current === refreshScope && refreshScope.version === version;
    refreshScope.inFlight = true;
    try {
      const next = await backend.load(account);
      if (!isCurrent()) return;
      setSnap(next);
      setLoadError(false);
    } catch (error) {
      if (!isCurrent()) return;
      console.error("Fusion backend load failed", error);
      setLoadError(true);
    } finally {
      if (isCurrent()) refreshScope.inFlight = false;
    }
  }, [backend, account, refreshScope]);
  useEffect(() => {
    refreshScope.active = true;
    void refresh();
    const timer = setInterval(() => { if (!refreshScope.inFlight) void refresh(); }, 15_000);
    return () => {
      refreshScope.active = false;
      clearInterval(timer);
    };
  }, [refresh, refreshScope]);
  return { snap, loadError, refresh };
}
