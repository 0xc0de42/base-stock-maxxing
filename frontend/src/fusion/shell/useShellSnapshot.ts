"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address, Backend, Snapshot } from "../core";

const SHELL_POLL_MS = 15_000;

/** Unified mode: factory, quote, block and wallet balances from `Backend.loadShell`. Its market
 * collections are empty by contract; tables read AssetRows instead. There is no aggregate fallback when
 * the host lacks the method or the read fails. Mirrors `useFusionSnapshot` so the shell can switch hooks. */
export function useShellSnapshot(backend: Backend, account: Address | undefined, enabled: boolean) {
  // Each wallet/backend context owns its in-flight read; superseded reads cannot publish.
  const refreshScope = useMemo(
    () => ({ active: true, controller: undefined as AbortController | undefined }),
    [backend, account, enabled],
  );
  const refreshScopeRef = useRef(refreshScope);
  refreshScopeRef.current = refreshScope;
  // Ownership is checked during render, before effects run. A prior account or backend's
  // snapshot must never become actionable while its replacement is still loading.
  const [state, setState] = useState<{
    scope: typeof refreshScope;
    snap: Snapshot | null;
    loadError: boolean;
  } | null>(null);
  const refresh = useCallback(async () => {
    if (!enabled || !refreshScope.active || refreshScopeRef.current !== refreshScope) return;
    refreshScope.controller?.abort();
    const controller = new AbortController();
    refreshScope.controller = controller;
    const isCurrent = () => !controller.signal.aborted && refreshScopeRef.current === refreshScope;
    const fail = () => setState(previous => ({
      scope: refreshScope,
      snap: previous?.scope === refreshScope ? previous.snap : null,
      loadError: true,
    }));
    try {
      if (!backend.loadShell) {
        console.error("Fusion shell read failed", "UNSUPPORTED");
        fail();
        return;
      }
      const result = await backend.loadShell(account, controller.signal);
      if (!isCurrent()) return;
      if (result.kind === "ok") {
        setState({ scope: refreshScope, snap: result.value, loadError: false });
      } else if (result.error.code !== "CANCELLED") {
        console.error("Fusion shell read failed", result.error.code);
        fail();
      }
    } catch (defect) {
      // Adapters translate expected failures into results; a throw here is a defect. Surface it, don't hang.
      if (!isCurrent()) return;
      console.error("Fusion shell read defect", defect);
      fail();
    } finally {
      if (refreshScope.controller === controller) refreshScope.controller = undefined;
    }
  }, [backend, account, refreshScope, enabled]);
  useEffect(() => {
    if (!enabled) { setState(null); return; }
    refreshScope.active = true;
    void refresh();
    const timer = setInterval(() => { if (!refreshScope.controller) void refresh(); }, SHELL_POLL_MS);
    return () => {
      refreshScope.active = false;
      refreshScope.controller?.abort();
      clearInterval(timer);
    };
  }, [refresh, refreshScope, enabled]);
  const current = enabled && state?.scope === refreshScope ? state : null;
  return { snap: current?.snap ?? null, loadError: current?.loadError ?? false, refresh };
}
