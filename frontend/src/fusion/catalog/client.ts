import type { AssetInfo } from "../core";
import { mergeCatalogRows, type CatalogFeed, type CatalogPage, type CatalogSource, type CatalogStatus } from "./types";

export const CATALOG_REFRESH_MS = 60_000;
interface SourceState { rows: AssetInfo[]; cursor: string | null; started: boolean; loading: boolean; incomplete: boolean;
  error?: string; observedAt?: number; fetchedAt?: number; coverage?: string; generation: number; seen: Set<string>; controller?: AbortController }
export interface CatalogSnapshot { assets: AssetInfo[]; statuses: CatalogStatus[]; loading: boolean; hasMore: boolean }
const emptySource = (): SourceState => ({ rows: [], cursor: null, started: false, loading: false, incomplete: false, generation: 0, seen: new Set() });

/** One bounded request per source. A failed source never discards another source's results. */
export class CatalogStore {
  private states = new Map<CatalogSource, SourceState>();
  private listeners = new Set<() => void>();
  private snapshot: CatalogSnapshot;
  private readonly initial: CatalogSnapshot;
  constructor(readonly query: string, readonly feed: CatalogFeed, readonly sources: CatalogSource[],
    private readonly request: typeof fetch = (...args) => fetch(...args), private readonly clock: () => number = Date.now) {
    sources.forEach(source => this.states.set(source, emptySource()));
    this.snapshot = this.build(); this.initial = this.snapshot;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => this.initial;
  private build(): CatalogSnapshot {
    const statuses = this.sources.map(source => {
      const s = this.states.get(source)!;
      return { source, loading: s.loading, error: s.error, incomplete: s.incomplete,
        stale: s.fetchedAt !== undefined && this.clock() - s.fetchedAt >= CATALOG_REFRESH_MS,
        hasMore: !s.started || !!s.cursor, observedAt: s.observedAt, coverage: s.coverage, count: s.rows.length };
    });
    return { assets: mergeCatalogRows(this.sources.map(source => this.states.get(source)!.rows), this.feed === "trending"),
      statuses, loading: statuses.some(s => s.loading), hasMore: statuses.some(s => s.hasMore && !s.error) };
  }
  private publish() { this.snapshot = this.build(); this.listeners.forEach(listener => listener()); }
  async page(source: CatalogSource, reset = false): Promise<void> {
    const state = this.states.get(source);
    if (!state || (!reset && (state.loading || (state.started && !state.cursor)))) return;
    if (reset) { state.controller?.abort(); state.generation++; }
    const generation = state.generation, cursor = reset ? null : state.cursor;
    const controller = new AbortController(); state.controller = controller;
    state.loading = true; state.error = undefined; this.publish();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const params = new URLSearchParams({ source, q: this.query, sortBy: this.feed === "trending" ? "trending" : "deployed-at", limit: "20" });
      if (cursor) params.set("cursor", cursor);
      const response = await this.request(`/api/assets?${params}`, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 429 ? "Source is rate limited. Retry shortly." : "Source is unavailable. Other sources remain usable.");
      const page: CatalogPage = await response.json();
      if (page.source !== source || page.chainId !== 8453 || !Array.isArray(page.assets) || page.assets.length > 20 ||
        (page.nextCursor !== null && (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor.length > 4096))) throw new Error("Invalid catalog response");
      if (page.assets.some(asset => asset.chainId !== 8453 || !/^0x[\da-f]{40}$/i.test(asset.address) || !Array.isArray(asset.sources) || !asset.sources.includes(source))) throw new Error("Catalog returned an invalid asset identity");
      if (generation !== state.generation) return;
      if (page.nextCursor && (page.nextCursor === cursor || (!reset && state.seen.has(page.nextCursor)))) throw new Error("Source repeated a page cursor. Refresh this source.");
      if (reset) state.seen.clear();
      if (cursor) state.seen.add(cursor);
      state.rows = mergeCatalogRows([reset ? [] : state.rows, page.assets]);
      state.cursor = page.nextCursor; state.started = true;
      state.incomplete = reset ? page.incomplete : state.incomplete || page.incomplete;
      state.observedAt = Number.isFinite(page.observedAt) ? page.observedAt : undefined;
      state.coverage = page.coverage; state.fetchedAt = this.clock();
    } catch (error) {
      if (generation === state.generation) state.error = controller.signal.aborted ? "Source request timed out. Retry this source."
        : error instanceof Error ? error.message : "Unable to load this source.";
    } finally {
      clearTimeout(timer);
      if (generation === state.generation) { state.loading = false; state.controller = undefined; this.publish(); }
    }
  }
  start = () => Promise.allSettled(this.sources.filter(source => !this.states.get(source)!.started && !this.states.get(source)!.loading).map(source => this.page(source)));
  more = () => Promise.allSettled(this.sources.filter(source => !this.states.get(source)!.error).map(source => this.page(source)));
  refresh = (source?: CatalogSource) => Promise.allSettled((source ? [source] : this.sources).map(id => this.page(id, true)));
  refreshExpired = () => {
    this.publish();
    return Promise.allSettled(this.sources.filter(source => {
      const state = this.states.get(source)!;
      return !state.loading && state.fetchedAt !== undefined && this.clock() - state.fetchedAt >= CATALOG_REFRESH_MS;
    }).map(source => this.page(source, true)));
  };
}

const stores = new Map<string, CatalogStore>();
export function catalogStore(query: string, feed: CatalogFeed, sources: CatalogSource[]): CatalogStore {
  const key = JSON.stringify([8453, sources, feed, query]);
  let store = stores.get(key);
  if (!store) {
    if (stores.size >= 20) stores.delete(stores.keys().next().value!);
    store = new CatalogStore(query, feed, sources); stores.set(key, store);
  }
  return store;
}
