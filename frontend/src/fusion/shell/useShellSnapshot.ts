"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { logger } from "../../config/logger";
import type { Address, Backend, Snapshot } from "../core";
import { subscribeLaunchEvidence, type LaunchEvidence } from "../live/launchReceipt";
import { reconcileAssetLaunch } from "../assets/useAssetData";

const SHELL_POLL_MS = 15_000;

/** Factory, quote, block and wallet balances from `Backend.loadShell`. Its market collections are empty by contract:
 * tables read AssetRows instead. A failed read never falls back to loading every market. */
export function useShellSnapshot(backend: Backend, account: Address | undefined) {
  // Each wallet/backend context owns its in-flight read; superseded reads cannot publish.
  const refreshScope = useMemo(
    () => ({
      active: true,
      controller: undefined as AbortController | undefined,
      releaseUntil: 0,
      launch: undefined as LaunchEvidence | undefined,
      retry: undefined as ReturnType<typeof setTimeout> | undefined,
    }),
    [backend, account],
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
  const load = useCallback(async () => {
    if (!refreshScope.active || refreshScopeRef.current !== refreshScope) return;
    refreshScope.controller?.abort();
    const controller = new AbortController();
    refreshScope.controller = controller;
    const isCurrent = () => !controller.signal.aborted && refreshScopeRef.current === refreshScope;
    const fail = () =>
      setState((previous) => ({
        scope: refreshScope,
        snap: previous?.scope === refreshScope ? previous.snap : null,
        loadError: true,
      }));
    try {
      const result = await backend.loadShell(account, controller.signal);
      if (!isCurrent()) return;
      if (result.kind === "ok") {
        const launch = refreshScope.launch;
        const head = result.value.live?.block;
        if (
          launch &&
          (!head ||
            head.number < launch.block.number ||
            (head.number === launch.block.number && head.hash !== launch.block.hash))
        ) {
          // A lagging RPC cannot replace the required receipt-block view. A visible poll will retry.
          fail();
          return;
        }
        refreshScope.launch = undefined;
        setState({ scope: refreshScope, snap: result.value, loadError: false });
      } else if (result.error.code !== "CANCELLED") {
        logger.error("shell.read.failed", { code: result.error.code });
        fail();
      }
    } catch (defect) {
      // Adapters translate expected failures into results; a throw here is a defect. Surface it, don't hang.
      if (!isCurrent()) return;
      logger.error("shell.read.defect", { error: defect });
      fail();
    } finally {
      if (refreshScope.controller === controller) refreshScope.controller = undefined;
    }
  }, [backend, account, refreshScope]);
  /** Starts a read that nobody waits for. `load` shows a failed read itself, so only a defect in `load` arrives here. */
  const startLoad = useCallback(() => {
    load().catch((error: unknown) => logger.error("shell.load.defect", { error }));
  }, [load]);
  // The confirmed-launch callback awaits refresh. Share the in-flight read and
  // release that callback immediately once the verified receipt supplies the destination.
  const refresh = useCallback(async () => {
    if (refreshScope.releaseUntil > Date.now()) {
      refreshScope.releaseUntil = 0;
      if (refreshScope.launch && !refreshScope.controller) startLoad();
      return;
    }
    await load();
  }, [refreshScope, load, startLoad]);
  const live = state?.scope === refreshScope ? state.snap?.live : undefined;
  useEffect(() => {
    if (!account) return;
    return subscribeLaunchEvidence(({ state, evidence }) => {
      if (
        !refreshScope.active ||
        refreshScopeRef.current !== refreshScope ||
        account.toLowerCase() !== evidence.account.toLowerCase()
      )
        return;
      reconcileAssetLaunch({ state, evidence });
      if (!live || live.chainId !== evidence.chainId || live.factory.toLowerCase() !== evidence.factory.toLowerCase())
        return;
      refreshScope.launch = state === "verified" ? evidence : undefined;
      if (state === "reorged") setState({ scope: refreshScope, snap: null, loadError: false });
      refreshScope.releaseUntil = state === "verified" ? Date.now() + 15_000 : 0;
      startLoad();
      clearTimeout(refreshScope.retry);
      refreshScope.retry = setTimeout(() => {
        if (refreshScope.active && document.visibilityState !== "hidden") {
          if (refreshScope.launch && !refreshScope.controller) startLoad();
        }
      }, 5_500);
    });
  }, [account, live, refreshScope, startLoad]);
  useEffect(() => {
    refreshScope.active = true;
    const poll = () => {
      if (document.visibilityState === "hidden" || navigator.onLine === false) return;
      if (!refreshScope.controller) startLoad();
    };
    poll();
    const timer = setInterval(poll, SHELL_POLL_MS);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("online", poll);
    return () => {
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("online", poll);
      clearTimeout(refreshScope.retry);
      refreshScope.active = false;
      refreshScope.controller?.abort();
      clearInterval(timer);
    };
  }, [startLoad, refreshScope]);
  const current = state?.scope === refreshScope ? state : null;
  return { snap: current?.snap ?? null, loadError: current?.loadError ?? false, refresh };
}
