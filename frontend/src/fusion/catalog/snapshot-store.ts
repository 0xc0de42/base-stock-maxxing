import {
  catalogSettledState,
  none,
  type CatalogClient,
  type CatalogHookValue,
  type CatalogQuery,
  type CatalogReadError,
  type CatalogRow,
  type CatalogSnapshot,
} from "@fusion/catalog-contracts";
import { catalogQueryKey } from "./snapshot-client";

export interface CatalogDataValue extends CatalogHookValue {
  /** Accumulated identities in server order; metrics remain observations, never defaults. */
  rows: CatalogRow[];
  /** Original validated pages preserve coverage, cache metadata and observation times. */
  pages: CatalogSnapshot[];
}
export function createCatalogStore(client: CatalogClient) {
  const listeners = new Set<() => void>();
  let query: CatalogQuery | undefined;
  let binding = "";
  let generation = 0;
  let active: AbortController | undefined;
  let value: CatalogDataValue = { state: { status: "loading" }, rows: [], pages: [], refresh, loadNextPage };
  function publish(next: Omit<CatalogDataValue, "refresh" | "loadNextPage">) {
    value = { ...next, refresh, loadNextPage };
    listeners.forEach((listener) => listener());
  }
  function cancel() {
    generation++;
    active?.abort();
    active = undefined;
  }
  async function read(request: CatalogQuery, append: boolean) {
    cancel();
    const current = generation;
    const controller = new AbortController();
    active = controller;
    const prior = value.pages.at(-1);
    publish({ ...value, state: prior ? { status: "refreshing", snapshot: prior } : { status: "loading" } });
    const result = await client.read(request, controller.signal);
    if (current !== generation || controller.signal.aborted) return;
    active = undefined;
    if (result.kind === "error") {
      if (result.error.code === "STALE_CURSOR" && request.cursor.kind === "some") {
        refresh();
        return;
      }
      publish({
        ...value,
        state: prior
          ? { status: "refresh-failed", snapshot: prior, error: result.error }
          : { status: "failed", error: result.error },
      });
      return;
    }
    const nextCursor = result.value.page.nextCursor;
    if (
      nextCursor.kind === "some" &&
      ((request.cursor.kind === "some" && request.cursor.value === nextCursor.value) ||
        (append &&
          value.pages.some(
            (page) => page.page.nextCursor.kind === "some" && page.page.nextCursor.value === nextCursor.value,
          )))
    ) {
      const error: CatalogReadError = {
        code: "INVALID_CONTRACT",
        issues: [{ path: "page.nextCursor", message: "Catalog continuation repeats an earlier page" }],
      };
      publish({
        ...value,
        state: prior ? { status: "refresh-failed", snapshot: prior, error } : { status: "failed", error },
      });
      return;
    }
    const pages = append ? [...value.pages, result.value] : [result.value];
    settle(pages, result.value);
  }
  function settle(pages: CatalogSnapshot[], snapshot: CatalogSnapshot) {
    const rows = new Map<string, CatalogRow>();
    for (const page of pages)
      for (const row of page.page.rows) {
        const key = `${row.identity.chainId}:${row.identity.address.toLowerCase()}`;
        // First occurrence owns rank and observations; provenance may be enriched by later pages.
        const previous = rows.get(key);
        rows.set(
          key,
          previous ? { ...previous, provenance: [...new Set([...previous.provenance, ...row.provenance])] } : row,
        );
      }
    // Earlier degraded pages must stay visible until a fresh first-page read replaces them.
    const degraded =
      pages.find((page) => page.page.freshness.status === "cached") ??
      pages.find((page) => page.page.coverage === "partial");
    publish({
      rows: [...rows.values()],
      pages,
      state: degraded
        ? catalogSettledState(degraded)
        : rows.size > 0
          ? { status: "ready", snapshot: pages[pages.length - 1] ?? snapshot }
          : catalogSettledState(snapshot),
    });
  }
  /** Replay only the loaded depth; never mix new first-page cursors with old pages. */
  async function poll() {
    if (!query || active) return;
    const pageCount = Math.max(1, value.pages.length);
    cancel();
    const current = generation;
    const controller = new AbortController();
    active = controller;
    const prior = value.pages.at(-1);
    publish({ ...value, state: prior ? { status: "refreshing", snapshot: prior } : { status: "loading" } });
    const pages: CatalogSnapshot[] = [];
    let request = { ...query, cursor: none<string>() };
    const cursors = new Set<string>();
    for (let index = 0; index < pageCount; index++) {
      const result = await client.read(request, controller.signal);
      if (current !== generation || controller.signal.aborted) return;
      if (result.kind === "error") {
        active = undefined;
        publish({
          ...value,
          state: prior
            ? { status: "refresh-failed", snapshot: prior, error: result.error }
            : { status: "failed", error: result.error },
        });
        return;
      }
      const next = result.value.page.nextCursor;
      if (next.kind === "some" && cursors.has(next.value)) {
        active = undefined;
        const error: CatalogReadError = {
          code: "INVALID_CONTRACT",
          issues: [{ path: "page.nextCursor", message: "Catalog continuation repeats an earlier page" }],
        };
        publish({
          ...value,
          state: prior ? { status: "refresh-failed", snapshot: prior, error } : { status: "failed", error },
        });
        return;
      }
      pages.push(result.value);
      if (next.kind === "none" || index === pageCount - 1) {
        active = undefined;
        settle(pages, result.value);
        return;
      }
      cursors.add(next.value);
      request = { ...query, cursor: next };
    }
  }
  function refresh() {
    if (query) void read({ ...query, cursor: none() }, false);
  }
  function loadNextPage() {
    const last = value.pages.at(-1);
    if (!query || active || !last || last.page.nextCursor.kind === "none") return;
    // An intersection observer must not continuously retry a malformed cursor.
    // Explicit refresh starts a new traversal and clears this failed state.
    if (value.state.status === "refresh-failed" && value.state.error.code === "INVALID_CONTRACT") return;
    void read({ ...query, cursor: last.page.nextCursor }, true);
  }
  return {
    poll: () => {
      void poll();
    },
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setQuery(next: CatalogQuery, scopeKey = "") {
      const nextBinding = JSON.stringify([catalogQueryKey(next), scopeKey]);
      if (binding === nextBinding) return;
      cancel();
      binding = nextBinding;
      query = next;
      publish({ state: { status: "loading" }, rows: [], pages: [] });
      void read(next, false);
    },
    dispose() {
      cancel();
      binding = "";
      query = undefined;
    },
  };
}
