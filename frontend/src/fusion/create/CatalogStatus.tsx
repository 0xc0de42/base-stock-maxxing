"use client";
import {
  assertNever,
  type CatalogReadError,
  type CatalogReadState,
  type CatalogRow,
  type CatalogSnapshot,
  type CatalogSource,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { SOURCE_NAMES } from "../catalog/types";
import { cx } from "../ui/classNames";
import { TEXT_DANGER, TEXT_MUTED, TEXT_WARNING } from "../ui/tokens";

type Tone = "muted" | "warning" | "danger";
interface Notice {
  text: string;
  tone: Tone;
  action?: "Retry" | "Refresh sources";
}
interface SourceLine {
  source: CatalogSource;
  count: number;
  warning?: SourceWarning;
  fetchedAtMs?: number;
}

const TONE: Record<Tone, string> = { muted: TEXT_MUTED, warning: TEXT_WARNING, danger: TEXT_DANGER };
const time = (ms: number) => new Date(ms).toLocaleTimeString();

/** Short user text only; provider diagnostics stay out of the picker. */
function warningText(warning: SourceWarning): string {
  switch (warning.code) {
    case "SOURCE_UNAVAILABLE":
      return "unavailable";
    case "SOURCE_RATE_LIMITED":
      return warning.retryAtMs.kind === "some" ? `rate limited until ${time(warning.retryAtMs.value)}` : "rate limited";
    case "SOURCE_INVALID_DATA":
      return "returned invalid data";
    default:
      return assertNever(warning.code);
  }
}

function errorText(error: CatalogReadError): string {
  switch (error.code) {
    case "CATALOG_UNAVAILABLE":
      return "Asset sources are unavailable.";
    case "RATE_LIMITED":
      return error.retryAtMs.kind === "some"
        ? `Too many requests; retry after ${time(error.retryAtMs.value)}.`
        : "Too many requests; retry shortly.";
    case "NETWORK_ERROR":
      return "Check your connection.";
    case "INVALID_CONTRACT":
      return "The catalog response was invalid.";
    case "INVALID_QUERY":
      return "This search isn't supported.";
    case "STALE_CURSOR":
      return "Loaded results expired.";
    case "CANCELLED":
      return "The request was cancelled.";
    default:
      return assertNever(error);
  }
}

function stateNotice(state: CatalogReadState): Notice | undefined {
  switch (state.status) {
    // The table shows its own loading line; rows remain visible while refreshing.
    case "loading":
    case "refreshing":
      return undefined;
    case "ready":
    case "empty":
      return { text: "", tone: "muted", action: "Refresh sources" };
    case "partial":
      return {
        text: "Some sources are unavailable. Showing results from the others.",
        tone: "warning",
        action: "Retry",
      };
    case "cached": {
      const { freshness } = state.snapshot.page;
      return {
        text: `Sources are unavailable. Showing saved results${freshness.status === "cached" ? ` from ${time(freshness.cachedAtMs)}` : ""}.`,
        tone: "warning",
        action: "Retry",
      };
    }
    case "failed":
      return { text: `Couldn't load assets. ${errorText(state.error)}`, tone: "danger", action: "Retry" };
    case "refresh-failed":
      return {
        text: `Couldn't update assets. ${errorText(state.error)} Showing previously loaded results.`,
        tone: "danger",
        action: "Retry",
      };
    default:
      return assertNever(state);
  }
}

/** Per-source failures reported by the latest read, initial or refresh; other states report none. */
function latestFailures(state: CatalogReadState): SourceWarning[] {
  switch (state.status) {
    case "loading":
    case "refreshing":
    case "ready":
    case "empty":
    case "partial":
    case "cached":
      return [];
    case "failed":
    case "refresh-failed":
      return state.error.code === "CATALOG_UNAVAILABLE" ? state.error.failedSources : [];
    default:
      return assertNever(state);
  }
}

/** Per-source coverage across every loaded page: a source that failed on any page stays flagged until a refresh.
 * The latest read's failures are applied last, so they replace older partial or cached page warnings. */
function sourceLines(
  state: CatalogReadState,
  sources: CatalogSource[],
  pages: CatalogSnapshot[],
  rows: CatalogRow[],
): SourceLine[] {
  // A failed read without per-source detail is explained by the notice alone.
  if (state.status === "failed" && state.error.code !== "CATALOG_UNAVAILABLE") return [];
  const latest = latestFailures(state);
  return sources.map((source) => {
    const line: SourceLine = { source, count: rows.filter((row) => row.provenance.includes(source)).length };
    for (const { page } of pages) {
      for (const coverage of page.sources) {
        if (coverage.source !== source) continue;
        switch (coverage.status) {
          case "complete":
            line.fetchedAtMs = Math.max(line.fetchedAtMs ?? 0, coverage.fetchedAtMs);
            break;
          case "failed":
            line.warning = coverage.warning;
            break;
          default:
            assertNever(coverage);
        }
      }
      if (page.freshness.status === "cached")
        line.warning = page.freshness.failures.find((failure) => failure.source === source) ?? line.warning;
    }
    line.warning = latest.find((failure) => failure.source === source) ?? line.warning;
    return line;
  });
}

/** Table copy when no row is shown, so a failed or degraded read never reads as "no matches". */
export function catalogEmptyLabel(state: CatalogReadState): string | undefined {
  switch (state.status) {
    case "loading":
    case "refreshing":
    case "ready":
    case "refresh-failed":
      return undefined;
    case "empty":
      return "No assets match in the requested sources.";
    case "partial":
      return "No matching assets from the available sources.";
    case "cached":
      return "No matching assets in the saved results.";
    case "failed":
      return "Assets couldn't be loaded. Retry above.";
    default:
      return assertNever(state);
  }
}

export function CatalogStatus({
  state,
  sources,
  pages,
  rows,
  repeatedPage,
  onRetry,
}: {
  state: CatalogReadState;
  sources: CatalogSource[];
  pages: CatalogSnapshot[];
  rows: CatalogRow[];
  /** The last page pointed back to a page already loaded; paging has stopped. */
  repeatedPage: boolean;
  onRetry(): void;
}) {
  const settled = state.status !== "loading" && state.status !== "refreshing";
  const notice: Notice | undefined =
    repeatedPage && settled
      ? { text: "The catalog repeated a page of results.", tone: "danger", action: "Retry" }
      : stateNotice(state);
  return (
    <div className="mb-3 space-y-2 text-xs">
      {sourceLines(state, sources, pages, rows).map((line) => (
        <div
          key={line.source}
          role={line.warning ? "alert" : "status"}
          className={line.warning ? TEXT_DANGER : TEXT_MUTED}
        >
          <strong>{SOURCE_NAMES[line.source]}</strong> · {line.count} loaded ·{" "}
          {line.warning
            ? warningText(line.warning)
            : line.fetchedAtMs === undefined
              ? "loading"
              : "source coverage loaded"}
          {line.fetchedAtMs !== undefined && <> · observed {time(line.fetchedAtMs)}</>}
        </div>
      ))}
      {notice && (
        <div role={notice.tone === "muted" ? "status" : "alert"} className={TONE[notice.tone]}>
          {notice.text}
          {notice.action && (
            <button type="button" onClick={onRetry} className={cx(notice.text && "ml-2", "underline")}>
              {notice.action}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
