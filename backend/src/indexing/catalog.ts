import { createHash, randomUUID } from "node:crypto";
import {
  decodeCatalogResponse,
  none,
  some,
  type AssetRow,
  type AssetSourceHealth,
  type CatalogHttpResponse,
  type CatalogPage,
  type CatalogRow,
  type CatalogSource,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { parseCatalogQuery } from "../../../packages/catalog-domain/src/query.js";
import { orderedRows, SNAPSHOT_LIMIT, SNAPSHOT_TTL_MS } from "../assets/load.js";
import { setBounded } from "../boundedMap.js";
import type { IndexedContext } from "./features.js";
import type { inventory } from "./inventory.js";

interface Cursor {
  expires: number;
  binding: string;
  revision: string;
  offset: number;
}

const missing = { status: "unavailable", reason: "not-reported" } as const;

function project(row: AssetRow, supply: CatalogRow["supply"] | undefined): CatalogRow {
  const { identity, execution, metadata, provenance } = row;
  return {
    identity,
    execution,
    provenance: provenance.filter((source) => source !== "fusion"),
    name: metadata.name,
    symbol: metadata.symbol,
    logoUrl: metadata.image,
    creator: none(),
    launchedAtMs: metadata.createdAtMs,
    price: missing,
    volume: missing,
    change: missing,
    supply: supply ?? missing,
    supplyValueUsd: missing,
    reportedChanges: [],
  };
}

function coverage(health: AssetSourceHealth[]): CatalogPage["sources"] {
  return health.flatMap((source): CatalogPage["sources"] => {
    if (source.source === "fusion") return [];
    const warning: SourceWarning = {
      source: source.source,
      code:
        source.reason.kind === "some" && source.reason.value === "invalid-data"
          ? "SOURCE_INVALID_DATA"
          : "SOURCE_UNAVAILABLE",
      retryAtMs: none(),
    };
    if (source.status === "unavailable" || source.fetchedAtMs.kind === "none")
      return [{ source: source.source, status: "failed", warning }];
    const info = { source: source.source, fetchedAtMs: source.fetchedAtMs.value };
    return source.enumeration === "complete" && source.status === "healthy"
      ? [{ ...info, status: "complete" }]
      : [{ ...info, status: "partial", warning }];
  });
}

const stale = () => Response.json({ code: "STALE_CURSOR" }, { status: 409 });
const unavailable = (sources: CatalogSource[]) =>
  Response.json(
    {
      code: "CATALOG_UNAVAILABLE",
      failedSources: sources.map((source) => ({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() })),
    },
    { status: 503 },
  );

/** GET has variable-size pages. Retain only offsets and bindings. A replay
 * must still match the live eligibility revision and the original filters. */
export function createIndexedCatalog() {
  const cursors = new Map<string, Cursor>();
  let sequence = 0n;
  return async (ctx: IndexedContext, source: ReturnType<typeof inventory>, request: Request): Promise<Response> => {
    const query = parseCatalogQuery(new URL(request.url));
    if (!query) return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
    const { sources, search, sort, pageSize, cursor } = query;
    const binding = JSON.stringify([sources, search, sort, pageSize]);
    const checkpoint = cursor.kind === "some" ? cursors.get(cursor.value) : undefined;
    if (cursor.kind === "some" && (!checkpoint || checkpoint.expires <= Date.now() || binding !== checkpoint.binding))
      return stale();
    const scope = { deploymentId: ctx.fork.factory, chainId: 8453 };
    const collection = await source.read({ scope, sources, includeTrending: sort === "provider-ranking" });
    if (collection.kind === "error") return checkpoint ? stale() : unavailable(sources);
    const data = collection.value;
    if (checkpoint && (checkpoint.revision !== data.dataRevision || checkpoint.expires <= Date.now())) return stale();
    // This contract has no capability field, so a listed token without current
    // checks would look usable. The load protocols carry those rows instead.
    const verified = { ...data, rows: data.rows.filter((row) => row.capabilities.status === "verified") };
    const ordered = orderedRows(verified, {
      view: "picker",
      scope,
      filters: { search, sources },
      sort:
        sort === "provider-ranking"
          ? sources.includes("clanker")
            ? "provider-trending"
            : "interleaved-discovery"
          : sort,
    });
    const offset = checkpoint?.offset ?? 0;
    const supplies = await source.supplies();
    const rows = ordered
      .slice(offset, offset + pageSize)
      .map((row) => project(row, supplies?.get(row.identity.address.toLowerCase())));
    const nextCursor = offset + rows.length < ordered.length ? some<string>(randomUUID()) : none<string>();
    if (nextCursor.kind === "some")
      setBounded(
        cursors,
        nextCursor.value,
        {
          binding,
          offset: offset + rows.length,
          revision: data.dataRevision,
          expires: checkpoint?.expires ?? Date.now() + SNAPSHOT_TTL_MS,
        },
        SNAPSHOT_LIMIT,
      );
    const health = coverage(
      data.sources.map((item) =>
        item.source === "clanker" && item.enumeration === "complete" && data.eligibilityComplete === false
          ? { ...item, enumeration: "partial" }
          : item,
      ),
    );
    const result: CatalogHttpResponse = {
      status: 200,
      body: {
        version: 1,
        resource: "catalog",
        streamId:
          "catalog:" +
          createHash("sha256")
            .update(JSON.stringify([ctx.fork, ctx.manifestHash, query]))
            .digest("hex"),
        revision: String(++sequence),
        page: {
          query,
          rows,
          nextCursor,
          coverage: health.every((item) => item.status === "complete") ? "complete" : "partial",
          sources: health,
          freshness: { status: "fresh" },
        },
      },
    };
    const parsed = decodeCatalogResponse(result);
    return parsed.kind === "ok"
      ? Response.json(parsed.value.body, { headers: { "cache-control": "no-store" } })
      : unavailable(sources);
  };
}
