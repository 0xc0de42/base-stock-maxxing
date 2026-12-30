"use client";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AssetDataValue } from "../assets/store";

/** The element that scrolls the list: the page (H0) or a bounded container (L2's 520px table). */
export type RowViewport = { kind: "window" } | { kind: "element"; ref: RefObject<HTMLElement | null> };

interface InfiniteRowsOptions {
  data: AssetDataValue;
  /** Identity address of every retained row, in render order. Rendered rows carry `data-row-key={key}`. */
  keys: readonly string[];
  viewport: RowViewport;
  /** Element whose top is offset 0 of the row geometry (the `ul` or `tbody` holding spacers and rows). */
  listRef: RefObject<HTMLElement | null>;
  /** A sticky header pinned to the top of the viewport (L2's `thead`). Rows under it are not visible, so
   * row offsets are measured from its bottom edge. */
  stickyRef?: RefObject<HTMLElement | null>;
  /** Initial row height before any row is measured. */
  estimatePx: number;
  /** Render only rows near the viewport. Off for wrapping grids, whose retained DOM is bounded by retention. */
  virtualize: boolean;
  /** Report the leading row and restore the saved anchor. Off for locally filtered views sharing a query. */
  track: boolean;
  /** Changes whenever the query changes; geometry and pending anchors of the old query are discarded. */
  resetKey: string;
}

interface InfiniteRows {
  start: number;
  end: number;
  /** Measured (or estimated) height of the retained rows before `start` and after `end`. */
  padTop: number;
  padBottom: number;
  /** Attach to elements placed before and after the list; they trigger automatic edge loading. */
  topSentinel: (element: HTMLElement | null) => void;
  bottomSentinel: (element: HTMLElement | null) => void;
}

type Leading = { key: string; offsetPx: number };
type Edge = "top" | "bottom";
/** The last automatic edge read: which edge, from which row window and leading row, and whether the store
 * actually started a request for it. A started read that left the same state behind is not repeated. */
type EdgeAttempt = { signature: string; started: boolean };
const OVERSCAN_PX = 800;
const INITIAL_ROWS = 40;
const EDGE_MARGIN_PX = 600;
const EDGE_MARGIN = `${EDGE_MARGIN_PX}px 0px`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sameLeading = (a: Leading | null, b: Leading | null) =>
  !!a && !!b && same(a.key, b.key) && a.offsetPx === b.offsetPx;
/** Automatic loading only runs from a settled state; errors wait for an explicit Retry. */
const settled = (data: AssetDataValue) => data.state.status === "ready";

/** Queries (by `resetKey`) whose last reported position was scrolled away from the top of the scroller.
 * Only these have a saved user viewport. For any other query the store's first-row/offset-0 anchor is its
 * default for a fresh load, not a position to scroll to. Bounded; lives as long as the in-memory stores. */
const scrolledQueries = new Set<string>();
const MAX_SCROLLED_QUERIES = 64;
function rememberScrolled(query: string, scrolled: boolean) {
  scrolledQueries.delete(query);
  if (!scrolled) return;
  scrolledQueries.add(query);
  if (scrolledQueries.size > MAX_SCROLLED_QUERIES)
    scrolledQueries.delete(scrolledQueries.values().next().value ?? query);
}

/** Infinite-list geometry over the store's retained window. The store owns batches, eviction and the
 * three-batch lookahead; this hook owns pixels: measured heights by identity, the rendered slice, scroll
 * anchoring across prepends/evictions/refreshes, and observer-driven edge loading. */
export function useInfiniteRows({
  data,
  keys,
  viewport,
  listRef,
  stickyRef,
  estimatePx,
  virtualize,
  track,
  resetKey,
}: InfiniteRowsOptions): InfiniteRows {
  // Heights of the current query's retained rows only: cleared per query and pruned on eviction.
  const heights = useRef(new Map<string, number>());
  const [version, setVersion] = useState(0);
  const [slice, setSlice] = useState<{ first?: string; last?: string }>({});
  /** The row kept fixed through layout changes. Only ever a row that was actually visible. */
  const leading = useRef<Leading | null>(null);
  /** What this view last told the store (or restored from it). */
  const reported = useRef<Leading | null>(null);
  /** A store anchor waiting to be scrolled to; reporting is suspended until it is applied. */
  const pending = useRef<Leading | null>(null);
  const seenAnchor = useRef<unknown>(null);
  /** Observed edge sentinels. Observers only wake edge loading; nearness is re-measured at decision time. */
  const sentinels = useRef<Record<Edge, HTMLElement | null>>({ top: null, bottom: null });
  const attempt = useRef<EdgeAttempt | null>(null);
  const latest = useRef(data);
  latest.current = data;
  const rowCount = useRef(keys.length);
  rowCount.current = keys.length;

  const elementRef = viewport.kind === "element" ? viewport.ref : undefined;
  const scroller = useCallback(() => elementRef?.current ?? undefined, [elementRef]);
  /** The visible row band in client coordinates: below a sticky header, above the viewport bottom. */
  const band = useCallback(() => {
    const element = scroller();
    const top = element ? element.getBoundingClientRect().top : 0;
    const height = element ? element.clientHeight : window.innerHeight;
    // A header may stick below another one: its `top` is the height of that one.
    const header = stickyRef?.current;
    const sticky = header
      ? header.getBoundingClientRect().height + (Number.parseFloat(getComputedStyle(header).top) || 0)
      : 0;
    return { top: top + sticky, bottom: top + height };
  }, [scroller, stickyRef]);
  const scrollBy = useCallback(
    (delta: number) => {
      // Corrections are instant even where CSS asks for smooth scrolling; an animated jump would be visible.
      const element = scroller();
      if (element) element.scrollTo({ top: element.scrollTop + delta, behavior: "instant" });
      else window.scrollTo({ top: window.scrollY + delta, behavior: "instant" });
    },
    [scroller],
  );

  const index = useMemo(() => new Map(keys.map((key, i) => [key.toLowerCase(), i])), [keys]);
  const offsets = useMemo(() => {
    const measured = [...heights.current.values()];
    const estimate = measured.length ? measured.reduce((sum, h) => sum + h, 0) / measured.length : estimatePx;
    const result = new Array<number>(keys.length + 1);
    result[0] = 0;
    keys.forEach((key, i) => {
      result[i + 1] = result[i] + (heights.current.get(key.toLowerCase()) ?? estimate);
    });
    return result;
    // version invalidates measured heights held in the ref; resetKey covers the per-query clear.
  }, [keys, estimatePx, version, resetKey]);

  const first = slice.first !== undefined ? index.get(slice.first) : undefined;
  const last = slice.last !== undefined ? index.get(slice.last) : undefined;
  const start = !virtualize ? 0 : Math.min(first ?? 0, keys.length);
  const end = !virtualize
    ? keys.length
    : Math.max(start, Math.min(keys.length, last !== undefined ? last + 1 : start + INITIAL_ROWS));
  const padTop = offsets[start] ?? 0;
  const padBottom = (offsets[keys.length] ?? 0) - (offsets[end] ?? 0);

  const rendered = useCallback(() => {
    const list = listRef.current;
    return list ? [...list.querySelectorAll<HTMLElement>("[data-row-key]")] : [];
  }, [listRef]);
  const rowElement = useCallback(
    (key: string) => rendered().find((element) => same(element.dataset.rowKey ?? "", key)),
    [rendered],
  );

  /** Leading row = first rendered row that intersects the visible band, with its signed offset from the
   * band top. After a jump past the rendered slice no rendered row is visible, and the answer is "none"
   * until the slice for the new position renders; a row from the old position is never reported. */
  const readLeading = useCallback((): Leading | null => {
    const { top, bottom } = band();
    for (const element of rendered()) {
      const rect = element.getBoundingClientRect();
      if (rect.top >= bottom) return null;
      if (rect.bottom > top + 1 && element.dataset.rowKey)
        return { key: element.dataset.rowKey, offsetPx: Math.round(rect.top - top) };
    }
    return null;
  }, [rendered, band]);

  /** Rows intersecting the viewport plus overscan, from geometry rather than DOM (rows may not be rendered). */
  const visibleSlice = useCallback(() => {
    const list = listRef.current;
    if (!list || !keys.length) return {};
    const { top, bottom } = band();
    const from = top - list.getBoundingClientRect().top - OVERSCAN_PX;
    const to = from + (bottom - top) + 2 * OVERSCAN_PX;
    let lo = 0;
    while (lo < keys.length - 1 && offsets[lo + 1] <= from) lo += 1;
    let hi = lo;
    while (hi < keys.length - 1 && offsets[hi + 1] < to) hi += 1;
    return { first: keys[lo].toLowerCase(), last: keys[hi].toLowerCase() };
  }, [keys, offsets, listRef, band]);

  /** Reads the visible leading row and tells the store. Returns it, or null while it is unknown. */
  const report = useCallback((): Leading | null => {
    if (pending.current) return null;
    const next = readLeading();
    leading.current = next;
    if (!track || !next || sameLeading(reported.current, next)) return next;
    reported.current = next;
    const element = scroller();
    rememberScrolled(resetKey, (element ? element.scrollTop : window.scrollY) > 1);
    latest.current.onLeadingRow(next.key, next.offsetPx);
    return next;
  }, [readLeading, track, scroller, resetKey]);

  /** Whether an edge sentinel is within the observers' margin of the scroller right now. Measured rather
   * than taken from the last observer entry, which is stale between a prepend/append and its next delivery. */
  const near = useCallback(
    (edge: Edge) => {
      const element = sentinels.current[edge];
      if (!element?.isConnected || typeof IntersectionObserver === "undefined") return false;
      const root = scroller()?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
      const rect = element.getBoundingClientRect();
      return rect.bottom >= root.top - EDGE_MARGIN_PX && rect.top <= root.bottom + EDGE_MARGIN_PX;
    },
    [scroller],
  );

  /** Edge reads only start from the row the user is actually looking at: the store's leading page decides
   * which pages a prepend/append evicts, so it is refreshed from the DOM immediately before the read.
   * The store ignores a read while another request (e.g. a viewport check started by that very report) is
   * outstanding; such a read is not marked started, and the store's next publish re-evaluates it. */
  const maybeLoad = useCallback(() => {
    const current = latest.current;
    if (!settled(current)) return;
    const edge: Edge | undefined =
      current.canLoadNext && near("bottom") ? "bottom" : current.canLoadPrevious && near("top") ? "top" : undefined;
    if (!edge) return;
    const now = report();
    if (track && !now) return;
    const signature = [edge, current.startRow, rowCount.current, now?.key ?? "", now?.offsetPx ?? ""].join("|");
    const previous = attempt.current;
    if (previous && previous.started && previous.signature === signature) return;
    attempt.current = { signature, started: false };
    if (edge === "bottom") current.loadNext();
    else current.loadPrevious();
  }, [report, track, near]);

  // A new query starts from its own saved anchor; nothing measured against the old rows positions it.
  useLayoutEffect(() => {
    heights.current.clear();
    leading.current = null;
    reported.current = null;
    pending.current = null;
    seenAnchor.current = null;
    attempt.current = null;
    setSlice({});
  }, [resetKey]);

  // Evicted rows drop their measurements, so height metadata stays bounded by the retained window.
  useLayoutEffect(() => {
    for (const key of heights.current.keys()) if (!index.has(key)) heights.current.delete(key);
  }, [index]);

  // A saved/returned anchor that differs from what this view last reported is restored after layout.
  useLayoutEffect(() => {
    if (!track || data.anchor === seenAnchor.current) return;
    seenAnchor.current = data.anchor;
    if (data.anchor.kind === "none") return;
    const anchor = { key: data.anchor.value.address, offsetPx: data.anchor.value.offsetPx };
    if (sameLeading(reported.current, anchor)) return;
    // The store's default (first retained row, offset 0) is not a saved viewport unless this query was
    // actually scrolled: a fresh load stays at the top (H0 keeps hero, controls and headers in view).
    const isDefault = anchor.offsetPx === 0 && keys.length > 0 && same(anchor.key, keys[0]);
    if (isDefault && !scrolledQueries.has(resetKey)) return;
    pending.current = anchor;
  }, [data.anchor, track, keys, resetKey]);

  // The store ignores a leading row while it refreshes. Once it accepts reports again, resend the row that
  // is actually visible so a later refresh or tab return restores it rather than an older anchor.
  useEffect(() => {
    if (!track || pending.current || data.state.status === "refreshing") return;
    const want = reported.current;
    if (!want) return;
    const anchor =
      data.anchor.kind === "some" ? { key: data.anchor.value.address, offsetPx: data.anchor.value.offsetPx } : null;
    if (!sameLeading(anchor, want)) data.onLeadingRow(want.key, want.offsetPx);
  }, [data, track]);

  // A read the store actually started; if it settles into the same state it is not repeated automatically.
  useEffect(() => {
    if (data.state.status === "navigating" && attempt.current) attempt.current.started = true;
  }, [data.state.status]);

  // Runs after every render: measure, restore, keep the leading row fixed, then settle the rendered slice.
  useLayoutEffect(() => {
    let changed = false;
    for (const element of rendered()) {
      const key = element.dataset.rowKey?.toLowerCase();
      const height = element.getBoundingClientRect().height;
      if (key && height > 0 && Math.abs((heights.current.get(key) ?? -1) - height) > 0.5) {
        heights.current.set(key, height);
        changed = true;
      }
    }
    if (changed) {
      setVersion((v) => v + 1);
      return;
    }
    const restore = pending.current;
    if (restore) {
      const element = rowElement(restore.key);
      if (element) {
        // Rounded down so sub-pixel scroll snapping never leaves a restored row partly under the header.
        scrollBy(Math.floor(element.getBoundingClientRect().top - band().top - restore.offsetPx));
        pending.current = null;
        leading.current = restore;
        reported.current = restore;
      } else if (virtualize && index.has(restore.key.toLowerCase())) {
        setSlice({
          first: restore.key.toLowerCase(),
          last: keys[
            Math.min(keys.length - 1, (index.get(restore.key.toLowerCase()) ?? 0) + INITIAL_ROWS)
          ]?.toLowerCase(),
        });
        return;
      }
      // An anchor outside the retained rows waits for the store's replacement rows; once the store settles
      // without it, the current position stands.
      else if (data.state.status === "ready" && keys.length) {
        pending.current = null;
        leading.current = null;
      }
    } else if (leading.current && !scroller() && window.scrollY <= 1) {
      // A page that was never scrolled has no position to hold: content growing above the list must not move it.
      leading.current = null;
    } else if (leading.current) {
      const element = rowElement(leading.current.key);
      if (element) {
        const delta = element.getBoundingClientRect().top - band().top - leading.current.offsetPx;
        if (Math.abs(delta) > 0.5) scrollBy(delta);
      }
    }
    if (virtualize) {
      const next = visibleSlice();
      if (next.first !== slice.first || next.last !== slice.last) {
        setSlice(next);
        return;
      }
    }
    // The slice for the current position is on screen: learn (and report) the row now visible there, then
    // give edge loading a chance that waited for it.
    if (!pending.current && !leading.current && report()) maybeLoad();
  });

  // Scroll handling reads the latest callbacks through a ref, so a re-render between a scroll and its frame
  // cannot cancel the frame and lose the user's position.
  const onFrame = useRef(() => {});
  onFrame.current = () => {
    report();
    if (!virtualize) return;
    const next = visibleSlice();
    setSlice((current) => (current.first === next.first && current.last === next.last ? current : next));
  };
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        onFrame.current();
      });
    };
    const target: HTMLElement | Window = scroller() ?? window;
    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(frame);
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [scroller]);

  // Re-check edges on every store publish: a sentinel that stayed visible does not fire again, and a read
  // the store skipped because a check was in flight becomes possible when that check's reply publishes
  // (which leaves status, row count and edge flags unchanged).
  useEffect(maybeLoad, [maybeLoad, data]);

  const observe = useCallback(
    (edge: Edge) => {
      let observer: IntersectionObserver | undefined;
      return (element: HTMLElement | null) => {
        observer?.disconnect();
        observer = undefined;
        sentinels.current[edge] = element;
        if (!element || typeof IntersectionObserver === "undefined") return;
        observer = new IntersectionObserver(() => maybeLoad(), { root: scroller() ?? null, rootMargin: EDGE_MARGIN });
        observer.observe(element);
      };
    },
    [maybeLoad, scroller],
  );
  const topSentinel = useMemo(() => observe("top"), [observe]);
  const bottomSentinel = useMemo(() => observe("bottom"), [observe]);

  return { start, end, padTop, padBottom, topSentinel, bottomSentinel };
}
