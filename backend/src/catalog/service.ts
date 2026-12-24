import type { RouteCandidates } from "./trading-routes/sweep";
import { parseCatalogQuery } from "../../../packages/catalog-domain/src/query";
export { parseCatalogQuery } from "../../../packages/catalog-domain/src/query";
import { createHash, randomUUID } from "node:crypto";
import {
  none,
  some,
  type CatalogHttpResponse,
  type CatalogPage,
  type CatalogQuery,
  type CatalogRow,
  type CatalogSource,
  type Option,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { createProviderReader, type Candidate, type ProviderRead } from "./providers";
import { setBounded } from "../boundedMap";

interface SourceState {
  source: CatalogSource;
  next: Option<string>;
  started: boolean;
  rows: Candidate[];
  fetchedAtMs: number;
  visited: string[];
}
interface Continuation {
  eligible?: RouteCandidates;
  binding: string;
  expires: number;
  sources: SourceState[];
  seen: string[];
  turn: number;
}
interface CachedPage {
  response: Extract<CatalogHttpResponse, { status: 200 }>;
  storedAtMs: number;
}
const identity = (row: CatalogRow) => `${row.identity.chainId}:${row.identity.address.toLowerCase()}`;
const binding = (query: CatalogQuery) => JSON.stringify({ ...query, cursor: none() });
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
function merge(first: CatalogRow, second: CatalogRow): CatalogRow {
  const priority: Record<CatalogSource, number> = { stocks: 0, clanker: 1 };
  const rank = (row: CatalogRow) => Math.min(...row.provenance.map((source) => priority[source]));
  if (rank(second) < rank(first)) return merge(second, first);
  const choose = <T extends { status: string }>(a: T, b: T): T =>
    a.status === "unavailable" || a.status === "inapplicable" ? b : a;
  return {
    ...first,
    provenance: [...new Set([...first.provenance, ...second.provenance])],
    price: choose(first.price, second.price),
    volume: choose(first.volume, second.volume),
    change: choose(first.change, second.change),
    supply: choose(first.supply, second.supply),
    supplyValueUsd: choose(first.supplyValueUsd, second.supplyValueUsd),
  };
}

/** Process-local bounded checkpoints preserve overflow and deduplication across opaque pages. */
export function createCatalogService(
  read: ProviderRead = createProviderReader(),
  now: () => number = Date.now,
  currentRoutes?: (hints: readonly string[]) => Promise<RouteCandidates>,
) {
  const continuations = new Map<string, Continuation>();
  const cache = new Map<string, CachedPage>();
  const pending = new Map<string, Promise<CatalogHttpResponse>>();
  let revision = 0n;
  const validCursor = (cursor: Option<string>, query: CatalogQuery) => {
    if (cursor.kind === "none") return true;
    const state = continuations.get(cursor.value);
    return state !== undefined && state.expires > now() && state.binding === binding(query);
  };
  const run = async (
    query: CatalogQuery,
    key: string,
    previous: CachedPage | undefined,
  ): Promise<CatalogHttpResponse> => {
    const bound = binding(query);
    const checkpoint = query.cursor.kind === "some" ? continuations.get(query.cursor.value) : undefined;
    if (query.cursor.kind === "some" && (!checkpoint || checkpoint.expires <= now() || checkpoint.binding !== bound))
      return { status: 409, body: { code: "STALE_CURSOR" } };
    if (
      checkpoint &&
      (checkpoint.seen.length >= 10_000 || checkpoint.sources.some((state) => state.visited.length >= 500))
    )
      return { status: 409, body: { code: "STALE_CURSOR" } };
    const states: SourceState[] = checkpoint
      ? structuredClone(checkpoint.sources)
      : query.sources.map((source) => ({
          source,
          next: none(),
          started: false,
          rows: [],
          fetchedAtMs: 0,
          visited: [],
        }));
    const seen = new Set(checkpoint?.seen ?? []);
    const failures: SourceWarning[] = [];
    const blockedSources = new Set<CatalogSource>();
    const coverage: CatalogPage["sources"] = [];
    await Promise.all(
      states.map(async (state) => {
        if (state.rows.length > 0 || (state.started && state.next.kind === "none")) {
          coverage.push({ source: state.source, status: "complete", fetchedAtMs: state.fetchedAtMs });
          return;
        }
        for (let scan = 0; scan < 4; scan++) {
          const result = await read(state.source, query, state.next);
          if (result.kind === "error") {
            blockedSources.add(state.source);
            failures.push(result.error);
            coverage.push({ source: state.source, status: "failed", warning: result.error });
            return;
          }
          if (
            result.value.next.kind === "some" &&
            (state.visited.includes(result.value.next.value) ||
              (state.next.kind === "some" && state.next.value === result.value.next.value))
          ) {
            const warning: SourceWarning = { source: state.source, code: "SOURCE_INVALID_DATA", retryAtMs: none() };
            blockedSources.add(state.source);
            failures.push(warning);
            coverage.push({ source: state.source, status: "failed", warning });
            return;
          }
          if (state.next.kind === "some") state.visited.push(state.next.value);
          state.started = true;
          state.next = result.value.next;
          state.fetchedAtMs = result.value.fetchedAtMs;
          const needle = query.search.toLowerCase();
          state.rows = result.value.rows.filter(
            ({ row }) =>
              !seen.has(identity(row)) &&
              (!needle ||
                [
                  row.identity.address,
                  row.name,
                  row.symbol,
                  ...(row.provenance.includes("stocks") ? ["cstocks"] : []),
                ].some((value) => value.toLowerCase().includes(needle))),
          );
          if (state.rows.length || state.next.kind === "none") {
            coverage.push({ source: state.source, status: "complete", fetchedAtMs: state.fetchedAtMs });
            return;
          }
        }
        // A bounded scan cannot establish no matches while upstream continuation remains.
        const warning: SourceWarning = { source: state.source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() };
        failures.push(warning);
        coverage.push({ source: state.source, status: "failed", warning });
      }),
    );
    if (failures.length === states.length) {
      if (previous && now() - previous.storedAtMs < 300_000) {
        const page = previous.response.body.page;
        return {
          status: 200,
          body: {
            ...previous.response.body,
            revision: String(++revision),
            page: {
              ...page,
              nextCursor: validCursor(page.nextCursor, query) ? page.nextCursor : none(),
              freshness: { status: "cached", cachedAtMs: previous.storedAtMs, servedAtMs: now(), failures },
            },
          },
        };
      }
      return { status: 503, body: { code: "CATALOG_UNAVAILABLE", failedSources: failures } };
    }
    // The rollback picker uses provider pages. Filter carried overflow as well
    // as fresh rows and keep page membership pinned to the original checks.
    let eligible = checkpoint?.eligible;
    if (currentRoutes && query.sources.includes("clanker")) {
      const hints = states
        .filter((s) => s.source === "clanker")
        .flatMap((s) => s.rows.map((c) => c.row.identity.address));
      const current = await currentRoutes(eligible ? [] : hints);
      const approved = new Set(current.addresses);
      if (
        eligible &&
        (eligible.block.kind === "none" ||
          current.block.kind === "none" ||
          current.block.value.hash !== eligible.block.value.hash ||
          eligible.addresses.some((token) => !approved.has(token)))
      )
        return { status: 409, body: { code: "STALE_CURSOR" } };
      eligible ??= current;
      const allowed = new Set(eligible.block.kind === "some" ? eligible.addresses : []);
      for (const state of states) {
        if (state.source === "clanker")
          state.rows = state.rows.filter((c) => allowed.has(c.row.identity.address.toLowerCase()));
      }
    }
    const candidates: Candidate[] = [];
    if (query.sort === "interleaved-discovery") {
      const count = Math.max(0, ...states.map((state) => state.rows.length));
      const turn = checkpoint?.turn ?? 0;
      const ordered = [...states.slice(turn), ...states.slice(0, turn)];
      for (let i = 0; i < count; i++)
        for (const state of ordered) {
          const candidate = state.rows[i];
          if (candidate) candidates.push(candidate);
        }
    } else {
      candidates.push(...states.flatMap((state) => state.rows));
      if (query.sort === "newest")
        candidates.sort(
          (a, b) =>
            (b.launchedAtMs.kind === "some" ? b.launchedAtMs.value : -1) -
            (a.launchedAtMs.kind === "some" ? a.launchedAtMs.value : -1),
        );
    }
    const merged = new Map<string, CatalogRow>();
    for (const candidate of candidates) {
      const id = identity(candidate.row),
        old = merged.get(id);
      merged.set(id, old ? merge(old, candidate.row) : candidate.row);
    }
    const rows = [...merged.values()].slice(0, query.pageSize);
    for (const row of rows) seen.add(identity(row));
    for (const state of states) state.rows = state.rows.filter((candidate) => !seen.has(identity(candidate.row)));
    // Outages cannot sustain pagination by themselves. A bounded matching scan may
    // continue only because it advanced through valid provider continuations.
    const hasMore = states.some(
      (state) => state.rows.length > 0 || (state.next.kind === "some" && !blockedSources.has(state.source)),
    );
    let nextCursor: Option<string> = none();
    // Bound session traversal as well as entry count. A fresh query is required after 10k identities.
    if (hasMore) {
      const cursor = randomUUID();
      setBounded(
        continuations,
        cursor,
        {
          eligible,
          binding: bound,
          expires: now() + 300_000,
          sources: states,
          seen: [...seen],
          turn: ((checkpoint?.turn ?? 0) + rows.length) % states.length,
        },
        64,
      );
      nextCursor = some(cursor);
    }
    const response: Extract<CatalogHttpResponse, { status: 200 }> = {
      status: 200,
      body: {
        version: 1,
        resource: "catalog",
        streamId: `catalog:${digest(key)}`,
        revision: String(++revision),
        page: {
          query,
          rows,
          nextCursor,
          coverage: failures.length ? "partial" : "complete",
          sources: coverage.sort((a, b) => a.source.localeCompare(b.source)),
          freshness: { status: "fresh" },
        },
      },
    };
    if (!eligible) setBounded(cache, key, { response, storedAtMs: now() }, 128);
    return response;
  };
  return async (query: CatalogQuery): Promise<CatalogHttpResponse> => {
    const key = JSON.stringify(query),
      cached = cache.get(key);
    // Validate cursor lifetime even when its response happens to be cached.
    if (!validCursor(query.cursor, query)) return { status: 409, body: { code: "STALE_CURSOR" } };
    // Cached pages may outlive their outgoing checkpoints after capacity eviction.
    // Rebuild those pages so a refresh never hands the client an already-dead cursor.
    if (cached && now() - cached.storedAtMs < 10_000 && validCursor(cached.response.body.page.nextCursor, query))
      return cached.response;
    const running = pending.get(key);
    if (running) return running;
    if (pending.size >= 8) return { status: 429, body: { code: "RATE_LIMITED", retryAtMs: some(now() + 1000) } };
    const operation = run(query, key, cached);
    pending.set(key, operation);
    try {
      return await operation;
    } finally {
      pending.delete(key);
    }
  };
}

export function createCatalogHandler(service = createCatalogService()) {
  return async (request: Request): Promise<Response> => {
    const query = parseCatalogQuery(new URL(request.url));
    const result: CatalogHttpResponse = query ? await service(query) : { status: 400, body: { code: "INVALID_QUERY" } };
    return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
  };
}
