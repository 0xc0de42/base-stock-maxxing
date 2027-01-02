import {
  ASSET_LOOKAHEAD_PAGES,
  ASSET_PAGE_SIZE,
  DISCOVER_TICKER_SIZE,
  none,
  some,
  type AssetLoadPage,
  type AssetLoadQuery,
  type AssetLoadRequestV2,
  type AssetLoadResponseV2,
  type AssetRow,
  type AssetSnapshotV2,
  type Option,
} from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import { assetQueryKey, type AssetClient, type AssetClientError } from "./client";
import {
  anchorCandidates,
  fitsWindow,
  mergeWindow,
  overlayMetrics,
  restoredAnchor,
  type AssetAnchor,
  type AssetMetadata,
} from "./window";

type AssetReadState =
  | { status: "loading" }
  | { status: "failed"; error: AssetClientError }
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
// Span two registry cache intervals without changing the normal polling cadence.
const LAUNCH_RETRY_MS = [1_000, 4_500, 5_500];
const LAUNCH_WARM_TIMEOUT_MS = 15_000;
const idle = () => {};
export const emptyAssetView: AssetDataValue = {
  state: { status: "loading" },
  snapshot: none(),
  pages: [],
  page: none(),
  ticker: [],
  anchor: none(),
  startRow: 0,
  canLoadPrevious: false,
  canLoadNext: false,
  loadPrevious: idle,
  loadNext: idle,
  refreshAvailable: false,
  canPrevious: false,
  canNext: false,
  onLeadingRow: idle,
  refresh: idle,
  next: idle,
  previous: idle,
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
  let warmTimeout: ReturnType<typeof setTimeout> | undefined;
  let stamp: Stamp | undefined;
  let visible = 0;
  let target = 0;
  let checkPending = false;
  let recovering = false;
  const launches = new Map<string, "verified" | "delayed" | "reorged">();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  // A successful metric check says nothing about a failed page. Keep it blocked until explicit retry.
  let failedPage: Extract<AssetReadState, { status: "retained-error" }> | undefined;
  let value: AssetDataValue = { ...emptyAssetView, refresh, next, previous, onLeadingRow, loadPrevious, loadNext };

  function publish(state: AssetReadState = { status: "ready" }) {
    const page = value.pages.find((p) => p.index === visible);
    const first = value.pages[0],
      last = value.pages.at(-1);
    value = {
      ...value,
      state,
      startRow: (first?.index ?? 0) * ASSET_PAGE_SIZE,
      canLoadPrevious: !!first && first.index > 0,
      canLoadNext: !!last && cursors.has(last.index + 1),
      page: page ? some(page) : none(),
      canPrevious: cursors.has(visible - 1),
      canNext: cursors.has(visible + 1),
    };
    listeners.forEach((listener) => listener());
  }
  function clearWarmTimeout() {
    clearTimeout(warmTimeout);
    warmTimeout = undefined;
  }
  function cancel() {
    clearWarmTimeout();
    clearTimeout(retry);
    retry = undefined;
    request?.abort();
    request = undefined;
    checkPending = false;
  }
  function awaitingLaunch() {
    for (const state of launches.values()) if (state !== "delayed") return true;
    return false;
  }
  function fail(error: AssetClientError, operation?: AssetLoadRequestV2["kind"]) {
    // A speculative miss leaves the retained window and full activation retry budget intact.
    if (!active && launches.size) return;
    target = visible;
    // A lagging registry is expected just after mining. Keep the last accepted
    // window in its loading state until the short retry budget is exhausted.
    if (awaitingLaunch() && active) {
      if (attempts < LAUNCH_RETRY_MS.length) {
        retry = setTimeout(refresh, LAUNCH_RETRY_MS[attempts++]);
        return;
      }
      // A verified share can slip off page zero. Watch for an order change
      // without blocking the retained window or requiring it on later launches.
      for (const [address, state] of launches) {
        if (state === "verified") launches.set(address, "delayed");
      }
    }
    if (operation === "continue") failedPage = { status: "retained-error", error };
    publish(
      failedPage ??
        (value.snapshot.kind === "some" ? { status: "retained-error", error } : { status: "failed", error }),
    );
  }
  function acceptLaunchPage(snapshot: AssetSnapshotV2, anchored: boolean, ticker: AssetRow[] = []) {
    const fusion = snapshot.sources.find((source) => source.source === "fusion");
    if (fusion?.status !== "healthy") return false;
    const first = snapshot.pages[0];
    const allowMixedPage = filters.sources.length > 1 && attempts >= LAUNCH_RETRY_MS.length;
    for (const [address, state] of launches) {
      if (state === "reorged") {
        const orphan = (row: AssetRow) => row.identity.address.toLowerCase() === address;
        if (ticker.some(orphan) || snapshot.pages.some((page) => page.rows.some(orphan))) return false;
      } else if (!anchored || first.index === 0) {
        const matches = first.rows.filter((row) => row.identity.address.toLowerCase() === address);
        if (!matches.length && (state === "delayed" || allowMixedPage)) continue;
        const owner = matches[0]?.extension;
        if (
          matches.length !== 1 ||
          owner?.kind !== "fusion" ||
          (owner.factory && owner.factory.toLowerCase() !== scope.deploymentId)
        )
          return false;
      }
    }
    return true;
  }
  function replace(snapshot: AssetSnapshotV2, observed: Stamp, anchors: string[], anchoredTicker?: AssetRow[]) {
    if (assetQueryKey(snapshot.query) !== assetQueryKey(query)) return fail(invalid);
    const { pages, ...metadata } = snapshot;
    const first = pages[0];
    const ticker =
      view !== "discover" ? [] : first.index === 0 ? first.rows.slice(0, DISCOVER_TICKER_SIZE) : anchoredTicker;
    if (!ticker) return fail(invalid);
    launches.clear();
    failedPage = undefined;
    if (snapshot.exhausted) recovering = false;
    stamp = { epoch: observed.epoch, sequence: observed.sequence };
    cursors.clear();
    watched.clear();
    tickerRevision = undefined;
    target = visible = first.index;
    value = {
      ...value,
      snapshot: some(metadata),
      pages: mergeWindow([], snapshot, cursors, visible),
      ticker,
      anchor: restoredAnchor(first, anchors, value.anchor),
      refreshAvailable: false,
    };
    publish();
    pump();
  }
  function append(snapshot: AssetSnapshotV2, index: number) {
    if (
      value.snapshot.kind === "none" ||
      !fitsWindow({
        previous: value.snapshot.value,
        received: snapshot,
        pages: value.pages,
        cursors,
        index,
        ticker: value.ticker,
      })
    )
      return fail(invalid, "continue");
    failedPage = undefined;
    const pages = mergeWindow(value.pages, snapshot, cursors, target);
    // A replay returns the immutable page. Its first rows may have newer observations in the ticker.
    if (index === 0 && pages[0].index === 0 && value.ticker.length) {
      pages[0] = { ...pages[0], rows: [...value.ticker, ...pages[0].rows.slice(value.ticker.length)] };
    }
    for (const page of watched.keys()) if (!pages.some((p) => p.index === page)) watched.delete(page);
    const metadata = value.snapshot.value;
    value = {
      ...value,
      pages,
      snapshot: some(
        index > visible
          ? { ...metadata, nextCursor: snapshot.nextCursor, exhausted: snapshot.exhausted }
          : { ...metadata, previousCursor: snapshot.previousCursor },
      ),
    };
    const arrived = pages.find((page) => page.index === target);
    if (arrived && target !== visible) move(arrived);
    publish();
    pump();
  }
  const livePicker =
    view === "picker" &&
    (sort === "provider-trending" || (filters.sources.length === 1 && filters.sources[0] === "clanker"));
  function observe(check: Observation, index: number) {
    if (value.snapshot.kind === "none") return;
    const metadata = value.snapshot.value;
    if (JSON.stringify(metadata.execution) !== JSON.stringify(check.execution)) return fail(invalid);
    const changed = metadata.orderRevision !== check.orderRevision;
    if (changed !== (check.status === "replacement")) return fail(invalid);
    // Follow incoming listings at the top. Deeper in the table the leading
    // address stays anchored and the existing refresh control offers the new order.
    if (changed && !failedPage && (launches.size || (livePicker && !needsAnchorRefresh()))) return refresh();
    if (value.pages.some((page) => page.index === index)) watched.set(index, check.dataRevision);
    if (value.ticker.length) tickerRevision = check.dataRevision;
    if (index !== visible) checkPending = true;
    value = {
      ...value,
      refreshAvailable: changed,
      snapshot: some({ ...metadata, sources: check.sources }),
      ticker: check.rows.length && value.ticker.length ? overlayMetrics(value.ticker, check.rows) : value.ticker,
      pages: !check.rows.length
        ? value.pages
        : value.pages.map((page) =>
            page.index === index || (page.index === 0 && value.ticker.length)
              ? { ...page, rows: overlayMetrics(page.rows, check.rows) }
              : page,
          ),
    };
    publish(failedPage);
    pump();
  }
  function recover(operation: AssetLoadRequestV2["kind"]) {
    if (failedPage && operation === "check") return;
    // A server in a restart loop must not create an unlimited refresh/continue cycle.
    if (recovering) {
      recovering = false;
      return fail({ code: "STALE_CURSOR" }, operation);
    }
    recovering = true;
    refresh();
  }
  function needsAnchorRefresh() {
    const anchor = value.anchor;
    return (
      anchor.kind === "some" &&
      (anchor.value.offsetPx < 0 ||
        anchor.value.address !== value.pages[0]?.rows[0]?.identity.address.toLowerCase() ||
        visible !== 0)
    );
  }
  function publishLoading() {
    publish({ status: value.snapshot.kind === "some" ? "refreshing" : "loading" });
  }
  function send(input: AssetLoadRequestV2, index: number) {
    if (request || (!active && input.kind !== "query")) return;
    const controller = new AbortController();
    request = controller;
    read(input, index, controller).catch((error: unknown) => {
      // The client answers an expected failure with a result; a throw here is a defect. Surface it, don't hang.
      logger.error("assets.read.defect", { kind: input.kind, error });
      const superseded = request !== undefined && request !== controller;
      if (superseded || controller.signal.aborted) return;
      cancel();
      fail(invalid, input.kind);
    });
  }
  async function read(input: AssetLoadRequestV2, index: number, controller: AbortController) {
    if (!active) warmTimeout = setTimeout(cancel, LAUNCH_WARM_TIMEOUT_MS);
    if (input.kind === "continue") publish({ status: "navigating" });
    if (active && (input.kind === "refresh" || input.kind === "query")) publishLoading();
    const result = await client.read(input, controller.signal);
    if (request !== controller || controller.signal.aborted) return;
    clearWarmTimeout();
    request = undefined;
    if (result.kind === "error") {
      if (result.error.code === "STALE_CURSOR" && (input.kind === "continue" || input.kind === "check"))
        return recover(input.kind);
      return fail(result.error, input.kind);
    }
    const response = result.value;
    if (response.kind !== input.kind) return fail(invalid, input.kind);
    if (stamp && response.epoch === stamp.epoch && response.sequence < stamp.sequence) return fail(invalid, input.kind);
    if (response.kind === "query" || response.kind === "refresh") {
      if (launches.size) {
        const anchored = response.kind === "refresh";
        if (!acceptLaunchPage(response.snapshot, anchored, anchored ? response.ticker : undefined))
          return fail({ code: "STALE_CURSOR" });
        // At the top, show the new first row. Restore a deliberate scroll position
        // through the server's anchor lookup, including across page boundaries.
        if (!anchored && needsAnchorRefresh()) return refreshAroundAnchor();
      }
      return replace(
        response.snapshot,
        response,
        input.kind === "refresh" ? input.anchors : [],
        response.kind === "refresh" ? response.ticker : undefined,
      );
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
    if (launches.size || value.snapshot.kind === "none") send({ version: 2, kind: "query", query }, 0);
    else refreshAroundAnchor();
  }
  function refreshAroundAnchor() {
    send(
      {
        version: 2,
        kind: "refresh",
        query,
        anchors: livePicker && !needsAnchorRefresh() ? [] : anchorCandidates(value.pages, value.anchor),
        ...(view === "discover" ? { includeTicker: true as const } : {}),
      },
      visible,
    );
  }
  function check() {
    if (awaitingLaunch() || (launches.size && value.snapshot.kind === "none")) {
      if (!request && !retry) refresh();
      return;
    }
    if (!active || value.snapshot.kind === "none" || value.page.kind === "none") return;
    if (request) {
      if (value.state.status === "navigating") checkPending = true;
      return;
    }
    const snapshot = value.snapshot.value;
    checkPending = false;
    if (Date.now() >= snapshot.expiresAtMs) {
      if (!failedPage) refresh();
      return;
    }
    // The accepted top ten are still visible after scrolling. Watch them on the same request.
    const ticker =
      value.ticker.length === DISCOVER_TICKER_SIZE && (visible !== 0 || tickerRevision !== watched.get(0))
        ? {
            addresses: value.ticker.map((row) => row.identity.address),
            dataRevision: tickerRevision ?? snapshot.dataRevision,
          }
        : undefined;
    const rows = ticker && visible === 0 ? value.page.value.rows.slice(DISCOVER_TICKER_SIZE) : value.page.value.rows;
    send(
      {
        version: 2,
        kind: "check",
        query,
        snapshotId: snapshot.snapshotId,
        dataRevision: watched.get(visible) ?? snapshot.dataRevision,
        orderRevision: snapshot.orderRevision,
        addresses: rows.map((row) => row.identity.address),
        ...(ticker ? { ticker } : {}),
      },
      visible,
    );
  }
  /** At most one outstanding read. Re-evaluate the viewport after every reply, including rapid navigation. */
  function pump() {
    if (!active || request || value.snapshot.kind === "none" || value.state.status === "retained-error") return;
    const last = value.pages[value.pages.length - 1];
    const index = target !== visible ? target : last.index + 1;
    const count = target !== visible ? 1 : Math.min(ASSET_LOOKAHEAD_PAGES, visible + ASSET_LOOKAHEAD_PAGES - index + 1);
    const cursor = cursors.get(index);
    if (cursor && count > 0) {
      send({ version: 2, kind: "continue", query, snapshotId: value.snapshot.value.snapshotId, cursor, count }, index);
    } else if (checkPending) check();
  }
  function move(page: AssetLoadPage, anchor = restoredAnchor(page, [], none())) {
    if (visible !== page.index && (watched.size > 0 || value.refreshAvailable)) checkPending = true;
    target = visible = page.index;
    value = { ...value, anchor };
  }
  function go(index: number) {
    if (
      !active ||
      value.state.status === "refreshing" ||
      value.state.status === "retained-error" ||
      !cursors.has(index)
    )
      return;
    target = index;
    const page = value.pages.find((p) => p.index === index);
    if (page) {
      move(page);
      publish(request ? { status: "navigating" } : { status: "ready" });
    }
    pump();
  }
  // Loading an evicted edge is explicit: observer repetition cannot advance through retained pages.
  function loadPrevious() {
    const first = value.pages[0];
    if (!active || request || awaitingLaunch() || !first || first.index === 0) return;
    if (!cursors.has(first.index - 1)) {
      refresh();
      return;
    }
    const cursor = cursors.get(first.index - 1);
    if (cursor && value.snapshot.kind === "some")
      send(
        { version: 2, kind: "continue", query, snapshotId: value.snapshot.value.snapshotId, cursor, count: 1 },
        first.index - 1,
      );
  }
  function loadNext() {
    const last = value.pages.at(-1);
    if (!active || request || awaitingLaunch() || !last) return;
    const cursor = cursors.get(last.index + 1);
    if (cursor && value.snapshot.kind === "some")
      send(
        { version: 2, kind: "continue", query, snapshotId: value.snapshot.value.snapshotId, cursor, count: 1 },
        last.index + 1,
      );
  }
  function next() {
    go(visible + 1);
  }
  function previous() {
    go(visible - 1);
  }
  function onLeadingRow(address: string, offsetPx: number) {
    if (!active || !Number.isFinite(offsetPx) || value.state.status === "refreshing") return;
    const key = address.toLowerCase();
    const current = value.anchor;
    if (current.kind === "some" && current.value.address === key && current.value.offsetPx === offsetPx) return;
    const page = value.pages.find((p) => p.rows.some((row) => row.identity.address.toLowerCase() === key));
    if (!page) return;
    move(page, some({ address: key, offsetPx }));
    publish(value.state);
    pump();
  }

  function reset() {
    failedPage = undefined;
    cancel();
    recovering = false;
    stamp = undefined;
    tickerRevision = undefined;
    cursors.clear();
    watched.clear();
    target = visible = 0;
    value = { ...emptyAssetView, refresh, next, previous, onLeadingRow, loadPrevious, loadNext };
    publish({ status: "loading" });
  }
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    activate(awaitingSeed = false) {
      if (active) return;
      active = true;
      if (request) {
        // The reader takes ownership of the in-flight launch query.
        clearWarmTimeout();
        failedPage = undefined;
        return publishLoading();
      }
      if (launches.size && (!failedPage || awaitingLaunch())) refresh();
      else if (value.snapshot.kind === "none") {
        if (!awaitingSeed && value.state.status !== "failed") refresh();
      } else if (failedPage) publish(failedPage);
      else if (value.snapshot.value.expiresAtMs <= Date.now()) refresh();
      else {
        publish();
        pump();
      }
    },
    pause() {
      active = false;
      cancel();
      target = visible;
    },
    reset() {
      launches.clear();
      reset();
    },
    launch(share: string, state: "verified" | "reorged") {
      const address = share.toLowerCase();
      launches.set(address, state);
      attempts = 0;
      if (
        state === "reorged" &&
        [...value.ticker, ...value.pages.flatMap((page) => page.rows)].some(
          (row) => row.identity.address.toLowerCase() === address,
        )
      )
        reset();
      if (active) refresh();
      else cancel();
    },
    warmLaunch(share: string) {
      // A scrolled window needs a second, anchored read. Leave both reads to activation.
      if (active || request || launches.get(share.toLowerCase()) !== "verified" || needsAnchorRefresh()) return;
      send({ version: 2, kind: "query", query }, 0);
    },
    seed(snapshot: AssetSnapshotV2, observed: Stamp) {
      if (!launches.size && value.snapshot.kind === "none" && !request && value.state.status === "loading")
        replace(snapshot, observed, []);
    },
    seedFailed(error: AssetClientError) {
      if (!launches.size && value.snapshot.kind === "none" && !request && value.state.status === "loading") fail(error);
    },
    check,
  };
}
export type AssetStore = ReturnType<typeof createAssetStore>;
