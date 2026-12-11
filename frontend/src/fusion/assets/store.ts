import {
  ASSET_LOOKAHEAD_PAGES, ASSET_PAGE_SIZE, DISCOVER_TICKER_SIZE, none, some,
  type AssetLoadPage, type AssetLoadQuery, type AssetLoadRequestV2, type AssetLoadResponseV2, type AssetRow, type AssetSnapshotV2, type Option,
} from "@fusion/catalog-contracts";
import { assetQueryKey, type AssetClient, type AssetClientError } from "./client";
import {
  anchorCandidates, fitsWindow, mergeWindow, overlayMetrics, restoredAnchor, type AssetAnchor, type AssetMetadata,
} from "./window";

export type AssetReadState = { status: "loading" } | { status: "failed"; error: AssetClientError }
  | { status: "ready" | "refreshing" | "navigating" }
  | { status: "retained-error"; error: AssetClientError };

export interface AssetDataValue {
  state: AssetReadState;
  snapshot: Option<AssetMetadata>;
  /** Retained, consecutive batches for an infinite list. page is the one containing its first visible row. */
  pages: AssetLoadPage[];
  page: Option<AssetLoadPage>;
  /** The accepted Discover order outlives page zero in the scrolling window. */
  ticker: AssetRow[];
  anchor: Option<AssetAnchor>;
  onLeadingRow(address: string, offsetPx: number): void;
  refreshAvailable: boolean;
  /** Absolute row index of the retained range. UI measures pixel heights separately. */
  startRow: number;
  canLoadPrevious: boolean;
  canLoadNext: boolean;
  loadPrevious(): void;
  loadNext(): void;
  canPrevious: boolean;
  canNext: boolean;
  refresh(): void;
  next(): void;
  previous(): void;
}
type Stamp = Pick<AssetLoadResponseV2, "epoch" | "sequence">;
type Observation = Extract<AssetLoadResponseV2, { kind: "check" }>;
const invalid = { code: "INVALID_CONTRACT" } as const;
const idle = () => {};
export const emptyAssetView: AssetDataValue = {
  state: { status: "loading" }, snapshot: none(), pages: [], page: none(), ticker: [], anchor: none(),
  startRow: 0, canLoadPrevious: false, canLoadNext: false, loadPrevious: idle, loadNext: idle,
  refreshAvailable: false, canPrevious: false, canNext: false,
  onLeadingRow: idle, refresh: idle, next: idle, previous: idle,
};

/** One immutable query per store. Only this store can advance the displayed cursor or change its snapshot. */
export function createAssetStore({ scope, view, filters, sort }: AssetLoadQuery, client: AssetClient) {
  const query = { scope, view, filters, sort };
  const listeners = new Set<() => void>();
  const cursors = new Map<number, string>();
  // A revision applies only to rows actually watched. An off-screen batch may still need its first update.
  const watched = new Map<number, string>();
  let tickerRevision: string | undefined;
  let active = false;
  let request: AbortController | undefined;
  let stamp: Stamp | undefined;
  let visible = 0;
  let target = 0;
  let checkPending = false;
  let recovering = false;
  // A successful metric check says nothing about a failed page. Keep it blocked until explicit retry.
  let failedPage: Extract<AssetReadState, { status: "retained-error" }> | undefined;
  let value: AssetDataValue = { ...emptyAssetView, refresh, next, previous, onLeadingRow, loadPrevious, loadNext };

  function publish(state: AssetReadState = { status: "ready" }) {
    const page = value.pages.find(p => p.index === visible);
    const first = value.pages[0], last = value.pages.at(-1);
    value = { ...value, state, startRow: (first?.index ?? 0) * ASSET_PAGE_SIZE,
      canLoadPrevious: !!first && first.index > 0,
      canLoadNext: !!last && cursors.has(last.index + 1), page: page ? some(page) : none(), canPrevious: cursors.has(visible - 1), canNext: cursors.has(visible + 1) };
    listeners.forEach(listener => listener());
  }
  function cancel() {
    request?.abort();
    request = undefined;
    checkPending = false;
  }
  function fail(error: AssetClientError, operation?: AssetLoadRequestV2["kind"]) {
    target = visible;
    if (operation === "continue") failedPage = { status: "retained-error", error };
    publish(failedPage ?? (value.snapshot.kind === "some" ? { status: "retained-error", error } : { status: "failed", error }));
  }
  function replace(snapshot: AssetSnapshotV2, observed: Stamp, anchors: string[], anchoredTicker?: AssetRow[]) {
    if (assetQueryKey(snapshot.query) !== assetQueryKey(query)) return fail(invalid);
    const { pages, ...metadata } = snapshot;
    const first = pages[0];
    const ticker = view !== "discover" ? [] : first.index === 0 ? first.rows.slice(0, DISCOVER_TICKER_SIZE) : anchoredTicker;
    if (!ticker) return fail(invalid);
    if (snapshot.exhausted) recovering = false;
    stamp = { epoch: observed.epoch, sequence: observed.sequence };
    cursors.clear();
    watched.clear();
    tickerRevision = undefined;
    target = visible = first.index;
    value = { ...value, snapshot: some(metadata), pages: mergeWindow([], snapshot, cursors, visible), ticker,
      anchor: restoredAnchor(first, anchors, value.anchor), refreshAvailable: false };
    publish();
    pump();
  }
  function append(snapshot: AssetSnapshotV2, index: number) {
    if (value.snapshot.kind === "none" || !fitsWindow(value.snapshot.value, snapshot, value.pages, cursors, index, value.ticker)) return fail(invalid, "continue");
    failedPage = undefined;
    const pages = mergeWindow(value.pages, snapshot, cursors, target);
    // A replay returns the immutable page. Its first rows may have newer observations in the ticker.
    if (index === 0 && pages[0].index === 0 && value.ticker.length) {
      pages[0] = { ...pages[0], rows: [...value.ticker, ...pages[0].rows.slice(value.ticker.length)] };
    }
    for (const page of watched.keys()) if (!pages.some(p => p.index === page)) watched.delete(page);
    const metadata = value.snapshot.value;
    value = { ...value, pages, snapshot: some(index > visible
      ? { ...metadata, nextCursor: snapshot.nextCursor, exhausted: snapshot.exhausted }
      : { ...metadata, previousCursor: snapshot.previousCursor }) };
    const arrived = pages.find(page => page.index === target);
    if (arrived && target !== visible) move(arrived);
    publish();
    pump();
  }
  function observe(check: Observation, index: number) {
    if (value.snapshot.kind === "none") return;
    const metadata = value.snapshot.value;
    if (JSON.stringify(metadata.execution) !== JSON.stringify(check.execution)) return fail(invalid);
    const changed = metadata.orderRevision !== check.orderRevision;
    if (changed !== (check.status === "replacement")) return fail(invalid);
    if (value.pages.some(page => page.index === index)) watched.set(index, check.dataRevision);
    if (value.ticker.length) tickerRevision = check.dataRevision;
    if (index !== visible) checkPending = true;
    value = { ...value, refreshAvailable: changed, snapshot: some({ ...metadata, sources: check.sources }),
      ticker: check.rows.length && value.ticker.length ? overlayMetrics(value.ticker, check.rows) : value.ticker,
      pages: !check.rows.length ? value.pages : value.pages.map(page => page.index === index || (page.index === 0 && value.ticker.length)
        ? { ...page, rows: overlayMetrics(page.rows, check.rows) } : page) };
    publish(failedPage);
    pump();
  }
  function recover(operation: AssetLoadRequestV2["kind"]) {
    if (failedPage && operation === "check") return;
    // A server in a restart loop must not create an unlimited refresh/continue cycle.
    if (recovering) { recovering = false; return fail({ code: "STALE_CURSOR" }, operation); }
    recovering = true;
    refresh();
  }
  async function send(input: AssetLoadRequestV2, index: number) {
    if (!active || request) return;
    const controller = new AbortController();
    request = controller;
    if (input.kind === "continue") publish({ status: "navigating" });
    if (input.kind === "refresh" || input.kind === "query") publish({ status: value.snapshot.kind === "some" ? "refreshing" : "loading" });
    const result = await client.read(input, controller.signal);
    if (request !== controller || controller.signal.aborted) return;
    request = undefined;
    if (result.kind === "error") {
      if (result.error.code === "STALE_CURSOR" && (input.kind === "continue" || input.kind === "check")) return recover(input.kind);
      return fail(result.error, input.kind);
    }
    const response = result.value;
    if (response.kind !== input.kind) return fail(invalid, input.kind);
    if (stamp && response.epoch === stamp.epoch && response.sequence < stamp.sequence) return fail(invalid, input.kind);
    if (response.kind === "query" || response.kind === "refresh") {
      return replace(response.snapshot, response, input.kind === "refresh" ? input.anchors : [],
        response.kind === "refresh" ? response.ticker : undefined);
    }
    if (!stamp || stamp.epoch !== response.epoch) return recover(input.kind);
    recovering = false;
    stamp = { epoch: response.epoch, sequence: response.sequence };
    if (response.kind === "continue") return append(response.snapshot, index);
    if (response.kind === "check") return observe(response, index);
    fail(invalid);
  }
  function refresh() {
    if (!active) return;
    cancel();
    failedPage = undefined;
    target = visible;
    if (value.snapshot.kind === "none") void send({ version: 2, kind: "query", query }, 0);
    else void send({ version: 2, kind: "refresh", query, anchors: anchorCandidates(value.pages, value.anchor),
      ...(view === "discover" ? { includeTicker: true as const } : {}) }, visible);
  }
  function check() {
    if (!active || value.snapshot.kind === "none" || value.page.kind === "none") return;
    if (request) { if (value.state.status === "navigating") checkPending = true; return; }
    const snapshot = value.snapshot.value;
    checkPending = false;
    if (Date.now() >= snapshot.expiresAtMs) {
      if (!failedPage) refresh();
      return;
    }
    // The accepted top ten are still visible after scrolling. Watch them on the same request.
    const ticker = value.ticker.length === DISCOVER_TICKER_SIZE && (visible !== 0 || tickerRevision !== watched.get(0))
      ? { addresses: value.ticker.map(row => row.identity.address), dataRevision: tickerRevision ?? snapshot.dataRevision } : undefined;
    const rows = ticker && visible === 0 ? value.page.value.rows.slice(DISCOVER_TICKER_SIZE) : value.page.value.rows;
    void send({ version: 2, kind: "check", query, snapshotId: snapshot.snapshotId,
      dataRevision: watched.get(visible) ?? snapshot.dataRevision, orderRevision: snapshot.orderRevision,
      addresses: rows.map(row => row.identity.address), ...(ticker ? { ticker } : {}) }, visible);
  }
  /** At most one outstanding read. Re-evaluate the viewport after every reply, including rapid navigation. */
  function pump() {
    if (!active || request || value.snapshot.kind === "none" || value.state.status === "retained-error") return;
    const last = value.pages[value.pages.length - 1];
    const index = target !== visible ? target : last.index + 1;
    const count = target !== visible ? 1 : Math.min(ASSET_LOOKAHEAD_PAGES, visible + ASSET_LOOKAHEAD_PAGES - index + 1);
    const cursor = cursors.get(index);
    if (cursor && count > 0) {
      void send({ version: 2, kind: "continue", query, snapshotId: value.snapshot.value.snapshotId, cursor, count }, index);
    } else if (checkPending) check();
  }
  function move(page: AssetLoadPage, anchor = restoredAnchor(page, [], none())) {
    if (visible !== page.index && (watched.size > 0 || value.refreshAvailable)) checkPending = true;
    target = visible = page.index;
    value = { ...value, anchor };
  }
  function go(index: number) {
    if (!active || value.state.status === "refreshing" || value.state.status === "retained-error" || !cursors.has(index)) return;
    target = index;
    const page = value.pages.find(p => p.index === index);
    if (page) {
      move(page);
      publish(request ? { status: "navigating" } : { status: "ready" });
    }
    pump();
  }
  // Loading an evicted edge is explicit: observer repetition cannot advance through retained pages.
  function loadPrevious() {
    const first = value.pages[0];
    if (!active || request || !first || first.index === 0) return;
    if (!cursors.has(first.index - 1)) { refresh(); return; }
    const cursor = cursors.get(first.index - 1);
    if (cursor && value.snapshot.kind === "some") void send({ version: 2, kind: "continue", query,
      snapshotId: value.snapshot.value.snapshotId, cursor, count: 1 }, first.index - 1);
  }
  function loadNext() {
    const last = value.pages.at(-1);
    if (!active || request || !last) return;
    const cursor = cursors.get(last.index + 1);
    if (cursor && value.snapshot.kind === "some") void send({ version: 2, kind: "continue", query,
      snapshotId: value.snapshot.value.snapshotId, cursor, count: 1 }, last.index + 1);
  }
  function next() { go(visible + 1); }
  function previous() { go(visible - 1); }
  function onLeadingRow(address: string, offsetPx: number) {
    if (!active || !Number.isFinite(offsetPx) || value.state.status === "refreshing") return;
    const key = address.toLowerCase();
    const current = value.anchor;
    if (current.kind === "some" && current.value.address === key && current.value.offsetPx === offsetPx) return;
    const page = value.pages.find(p => p.rows.some(row => row.identity.address.toLowerCase() === key));
    if (!page) return;
    move(page, some({ address: key, offsetPx }));
    publish(value.state);
    pump();
  }

  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    activate(awaitingSeed = false) {
      if (active) return;
      active = true;
      if (value.snapshot.kind === "none") {
        if (!awaitingSeed && value.state.status !== "failed") refresh();
      } else if (failedPage) publish(failedPage);
      else if (value.snapshot.value.expiresAtMs <= Date.now()) refresh();
      else { publish(); pump(); }
    },
    pause() { active = false; cancel(); target = visible; },
    reset() {
      failedPage = undefined;
      cancel(); recovering = false; stamp = undefined; tickerRevision = undefined; cursors.clear(); watched.clear(); target = visible = 0;
      value = { ...emptyAssetView, refresh, next, previous, onLeadingRow, loadPrevious, loadNext };
      publish({ status: "loading" });
    },
    seed(snapshot: AssetSnapshotV2, observed: Stamp) {
      if (value.snapshot.kind === "none" && !request && value.state.status === "loading") replace(snapshot, observed, []);
    },
    seedFailed(error: AssetClientError) {
      if (value.snapshot.kind === "none" && !request && value.state.status === "loading") fail(error);
    },
    check,
  };
}
export type AssetStore = ReturnType<typeof createAssetStore>;
