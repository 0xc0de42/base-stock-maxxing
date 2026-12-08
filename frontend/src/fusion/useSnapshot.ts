"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address, Backend, Snapshot } from "./core";
export function useFusionSnapshot(backend: Backend, account?: Address) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Each wallet/backend context owns its in-flight load. Superseded loads
  // cannot block the new context or publish its results/errors.
  const refreshScope = useMemo(
    () => ({ backend, account, inFlight: false, active: true }),
    [backend, account],
  );
  const refreshScopeRef = useRef(refreshScope);
  refreshScopeRef.current = refreshScope;
  const refresh = useCallback(async () => {
    const isCurrent = () =>
      refreshScope.active && refreshScopeRef.current === refreshScope;
    if (!isCurrent() || refreshScope.inFlight) return;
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
      refreshScope.inFlight = false;
    }
  }, [backend, account, refreshScope]);
  useEffect(() => {
    refreshScope.active = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => {
      refreshScope.active = false;
      clearInterval(timer);
    };
  }, [refresh, refreshScope]);
  return { snap, loadError, refresh };
}
