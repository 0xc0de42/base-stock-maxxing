import { ASSET_BUFFER_PAGES, none, some, type AssetLoadPage, type AssetLoadQuery, type AssetLoadResponse, type Option } from "@fusion/catalog-contracts";
import { assetQueryKey, type AssetClient, type AssetClientError } from "./client";

export type AssetReadState = { status: "loading" } | { status: "failed"; error: AssetClientError }
  | { status: "ready" | "refreshing" | "navigating" }
  | { status: "retained-error"; error: AssetClientError };
export interface AssetDataValue {
  state: AssetReadState;
  /** Metadata only: row payloads live exclusively in the bounded pages buffer. */
  snapshot: Option<Omit<AssetLoadResponse, "pages">>;
  pages: AssetLoadPage[];
  page: Option<AssetLoadPage>;
  canPrevious: boolean;
  canNext: boolean;
  refresh(): void;
  next(): void;
  previous(): void;
}
export const ASSET_CURSOR_HISTORY_LIMIT = 256;
export function createAssetStore(client: AssetClient) {
  const listeners = new Set<() => void>();
  const cursors = new Map<number, string>();
  let query: Option<AssetLoadQuery> = none();
  let generation = 0;
  let active: Option<AbortController> = none();
  let visible = 0;
  let value: AssetDataValue = { state: { status: "loading" }, snapshot: none(), pages: [], page: none(), canPrevious: false, canNext: false, refresh, next, previous };
  function publish(state: AssetReadState = { status: "ready" }) {
    const page = value.pages.find(p => p.index === visible);
    value = { ...value, state, page: page ? some(page) : none(), canPrevious: visible > 0 && cursors.has(visible - 1), canNext: cursors.has(visible + 1) };
    listeners.forEach(listener => listener());
  }
  function cancel() { generation++; if (active.kind === "some") active.value.abort(); active = none(); }
  function remember(index: number, cursor: string) {
    cursors.set(index, cursor);
    while (cursors.size > ASSET_CURSOR_HISTORY_LIMIT) {
      const farthest = [...cursors.keys()].sort((a, b) => Math.abs(b - visible) - Math.abs(a - visible))[0];
      if (farthest === undefined) break;
      cursors.delete(farthest);
    }
  }
  function fail(error: AssetClientError) { publish(value.snapshot.kind === "some" ? { status: "retained-error", error } : { status: "failed", error }); }
  async function replace(kind: "initial" | "refresh") {
    if (query.kind === "none") return;
    cancel(); const token = generation, controller = new AbortController(); active = some(controller);
    publish(value.snapshot.kind === "some" ? { status: "refreshing" } : { status: "loading" });
    const result = await client.read({ kind, query: query.value }, controller.signal);
    if (token !== generation || controller.signal.aborted) return;
    active = none();
    if (result.kind === "error") { fail(result.error); return; }
    const { pages, ...snapshot } = result.value;
    cursors.clear(); visible = 0;
    value = { ...value, pages, snapshot: some(snapshot) };
    for (const page of pages) remember(page.index, page.cursor);
    const last = pages.at(-1);
    if (last && snapshot.nextCursor.kind === "some") remember(last.index + 1, snapshot.nextCursor.value);
    publish();
  }
  async function readPage(index: number, navigate: boolean) {
    if (active.kind === "some" || value.snapshot.kind === "none") return;
    const cursor = cursors.get(index);
    if (!cursor) return;
    const snapshot = value.snapshot.value;
    const token = generation, controller = new AbortController(); active = some(controller);
    publish({ status: "navigating" });
    const result = await client.read({ kind: "continue", snapshotId: snapshot.snapshotId, cursor }, controller.signal);
    if (token !== generation || controller.signal.aborted) return;
    active = none();
    if (result.kind === "error") { fail(result.error); return; }
    const response = result.value, page = response.pages[0], nextCursor = response.nextCursor;
    if (!page || page.index !== index || response.dataRevision !== snapshot.dataRevision || assetQueryKey(response.query) !== assetQueryKey(snapshot.query)
      || response.snapshotId !== snapshot.snapshotId || page.cursor !== cursor || response.pages.length !== 1
      || (nextCursor.kind === "some" && [...cursors].some(([i, c]) => i !== index + 1 && c === nextCursor.value))) {
      fail({ code: "INVALID_CONTRACT" }); return;
    }
    if (navigate) visible = index;
    const pages = [...value.pages.filter(p => p.index !== index), page].sort((a, b) => a.index - b.index);
    // Keep the visible page and the nearest future pages; backward pages are replayable.
    const retained = pages.filter(p => p.index >= visible).slice(0, ASSET_BUFFER_PAGES);
    value = { ...value, pages: retained };
    remember(index, cursor);
    if (response.nextCursor.kind === "some") remember(index + 1, response.nextCursor.value);
    publish();
    replenish();
  }
  function replenish() {
    if (active.kind === "some" || value.state.status === "retained-error") return;
    const pages = value.pages.filter(p => p.index >= visible);
    const last = pages.at(-1);
    if (last && pages.length < ASSET_BUFFER_PAGES && cursors.has(last.index + 1)) void readPage(last.index + 1, false);
  }
  function go(index: number) {
    if (value.state.status === "refreshing" || value.state.status === "retained-error" || !cursors.has(index)) return;
    if (value.pages.some(p => p.index === index)) {
      visible = index;
      value = { ...value, pages: value.pages.filter(p => p.index >= visible) };
      publish(active.kind === "some" ? { status: "navigating" } : { status: "ready" }); replenish();
    } else void readPage(index, true);
  }
  function next() { go(visible + 1); }
  function previous() { go(visible - 1); }
  function refresh() { void replace("refresh"); }
  return { getSnapshot: () => value, subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setQuery(nextQuery: AssetLoadQuery) {
      if (query.kind === "some" && assetQueryKey(query.value) === assetQueryKey(nextQuery)) return;
      cancel(); query = some(nextQuery); cursors.clear(); visible = 0;
      value = { ...value, snapshot: none(), pages: [], page: none() }; publish({ status: "loading" }); void replace("initial");
    }, dispose() { cancel(); query = none(); },
  };
}
