"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LIVE_SNAPSHOT_POLL_MS } from "../../config/constants";
import type { Address, LiveSnapshot } from "./types";
import type { LiveBackend } from "./backend";

/** Invalidate identity synchronously. Coalesce polling, but never drop a receipt refresh. */
export function useLiveSnapshot(backend: LiveBackend | undefined, account?: Address) {
  const scope = useMemo(
    () => ({ backend, account, active: true, running: false, pending: false, minBlock: 0 }),
    [backend, account],
  );
  const current = useRef(scope);
  current.current = scope;
  const [value, setValue] = useState<{ scope: typeof scope; snapshot: LiveSnapshot }>();
  const [failure, setFailure] = useState<{ scope: typeof scope; message: string }>();
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(
    async (minimumBlock = 0) => {
      scope.minBlock = Math.max(scope.minBlock, minimumBlock);
      scope.pending = true;
      if (scope.running || !scope.backend || !scope.active || current.current !== scope) return;
      scope.running = true;
      setBusy(true);
      try {
        do {
          scope.pending = false;
          const snapshot = await scope.backend.load(scope.account);
          if (!scope.active || current.current !== scope) return;
          if (snapshot.block.number < scope.minBlock)
            throw new Error("Waiting for the RPC to reach the confirmed transaction block. Refresh shortly.");
          setValue({ scope, snapshot });
          setFailure(undefined);
        } while (scope.pending && scope.active && current.current === scope);
      } catch (error) {
        if (scope.active && current.current === scope)
          setFailure({ scope, message: error instanceof Error ? error.message : "Unable to refresh live data." });
      } finally {
        scope.running = false;
        if (scope.active && current.current === scope) setBusy(false);
      }
    },
    [scope],
  );
  useEffect(() => {
    scope.active = true;
    void refresh();
    const visibleRefresh = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = setInterval(visibleRefresh, LIVE_SNAPSHOT_POLL_MS);
    document.addEventListener("visibilitychange", visibleRefresh);
    return () => {
      scope.active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibleRefresh);
    };
  }, [scope, refresh]);
  return {
    snapshot: value?.scope === scope ? value.snapshot : undefined,
    error: failure?.scope === scope ? failure.message : undefined,
    busy,
    refresh,
  };
}
