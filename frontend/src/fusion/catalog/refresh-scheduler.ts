/** Injected visibility and timer boundaries keep polling testable without React or a DOM. */
export interface CatalogRefreshClock {
  visible(): boolean;
  schedule(callback: () => void, delayMs: number): () => void;
  onVisibilityChange(callback: () => void): () => void;
}
export const CATALOG_REFRESH_INTERVAL_MS = 30_000;
export function startCatalogRefresh(
  refresh: () => void,
  clock: CatalogRefreshClock,
  intervalMs = CATALOG_REFRESH_INTERVAL_MS,
): () => void {
  const delay = Number.isFinite(intervalMs) ? Math.max(1_000, intervalMs) : CATALOG_REFRESH_INTERVAL_MS;
  let stopped = false;
  let clearTimer: (() => void) | undefined;
  function arm() {
    clearTimer?.();
    clearTimer = undefined;
    if (stopped || !clock.visible()) return;
    clearTimer = clock.schedule(() => {
      clearTimer = undefined;
      if (stopped) return;
      if (clock.visible()) refresh();
      arm();
    }, delay);
  }
  const unsubscribe = clock.onVisibilityChange(arm);
  arm();
  return () => {
    stopped = true;
    clearTimer?.();
    unsubscribe();
  };
}
