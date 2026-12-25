import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  assetRowSchema,
  err,
  none,
  ok,
  some,
  type AssetLoadError,
  type AssetLoadQuery,
  type AssetRow,
  type AssetSource,
  type AssetSourceHealth,
  type CatalogSource,
  type ExecutionContext,
  type Result,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import type { ProviderRead, LaunchHint, Candidate } from "../catalog/providers";
import { normalizeCatalog, mergeAssets, qualifyFreshness, markStale, expireFusionObservations } from "./normalize";
import type { FusionRead, FusionReadError, FusionCollection } from "./fusion";
import type { RegistrationPositions } from "./registry";
import { unavailableSource } from "./sourceHealth";
import { withinDeadline } from "../deadline";
import { BASE_CHAIN_ID } from "../config/constants";
import type { Logger } from "../config/logger";
import type { StockRoutes } from "./stockRoutes";
export interface AssetCollection {
  requiresRouteProbe?: boolean;
  approvedClankerAddresses?: string[];
  launchHints?: LaunchHint[];
  clankerRanking?: string[];
  registrationPositions?: RegistrationPositions;
  dataRevision: string;
  rows: AssetRow[];
  sources: AssetSourceHealth[];
  createdAtMs: number;
  execution: ExecutionContext;
}
interface CollectionDeployment {
  deploymentId: string;
  chainId: typeof BASE_CHAIN_ID;
  execution: ExecutionContext;
  fusion: FusionRead;
  fusionFreshnessMs?: number;
  /** True once every block is verified. A check that fails logs why and resolves false; it never rejects. */
  validateFusion?: (collection: FusionCollection, requireHead?: boolean) => Promise<boolean>;
  requiresRouteProbe?: boolean;
  approvedClanker?: (address?: string) => Promise<AssetRow[]>;
  stockRoutes?: StockRoutes;
}
export interface RegistryRequest {
  requireHead?: boolean;
  visible?: readonly string[];
}
interface CollectionRequest {
  scope: AssetLoadQuery["scope"];
  /** Every source when absent. */
  sources?: AssetSource[];
  /** Return only these tokens, in this order. */
  addresses?: string[];
  /** Answer even when every source is unavailable, as long as Clanker was requested. */
  allowMissingClanker?: boolean;
  registry?: RegistryRequest;
}
export type CollectionRead = (request: CollectionRequest) => Promise<Result<AssetCollection, AssetLoadError>>;
const COLLECTION_TTL_MS = 30_000;
export const REGISTRY_TTL_MS = 5_000;
const SOURCE_STALE_RETENTION_MS = 300_000;
const COLLECTION_PROVIDER_PAGE_LIMIT = 16;
const COLLECTION_SCAN_BUDGET_MS = 20_000;
const COLLECTION_DEADLINE_MS = 35_000;
interface CollectionOptions {
  logger: Logger;
  now?: () => number;
  budgets?: { scanMs: number; deadlineMs: number };
}
type Slice = {
  rows: AssetRow[];
  health: AssetSourceHealth;
  approvedClankerAddresses?: string[];
  launchHints?: LaunchHint[];
  fusion?: FusionCollection;
  clankerRanking?: string[];
};
interface ExternalRead {
  source: CatalogSource;
  /** Aborts when no further provider page may start. */
  scan: AbortSignal;
  /** Aborts when the read has to answer with what it has. */
  deadline: AbortSignal;
  /** One lowercase token address. Every ranked token when absent. */
  search?: string;
}
const all: AssetSource[] = ["fusion", "clanker", "stocks"];
const warningReason = ({ code }: SourceWarning): AssetSourceHealth["reason"] =>
  some(
    code === "SOURCE_INVALID_DATA"
      ? "invalid-data"
      : code === "SOURCE_RATE_LIMITED"
        ? "rate-limited"
        : "upstream-failure",
  );
const unavailable = (source: AssetSource, invalid = false): Slice => ({
  rows: [],
  health: unavailableSource(source, invalid ? "invalid-data" : "upstream-failure"),
});

/** Only the deployed executor rules a stock out. If it can't be read, the check before launch still decides. */
function withStockRoute(row: AssetRow, routes: Awaited<ReturnType<StockRoutes>>): AssetRow {
  if (
    row.classification !== "stock-token" ||
    routes.kind === "none" ||
    routes.value.has(row.identity.address.toLowerCase())
  )
    return row;
  return {
    ...row,
    capabilities: { status: "unavailable", deploymentId: row.capabilities.deploymentId, reason: "route-unavailable" },
  };
}

/** Cache and coalesce each independent source. A blocked external feed never owns
 * the registry's refresh deadline or prevents a Fusion-only response. */
export function createAssetCollection(
  deployments: readonly CollectionDeployment[],
  read: ProviderRead,
  {
    logger,
    now = Date.now,
    budgets = { scanMs: COLLECTION_SCAN_BUDGET_MS, deadlineMs: COLLECTION_DEADLINE_MS },
  }: CollectionOptions,
): CollectionRead {
  // defect: the server builds one collection per configured factory, each with a single deployment
  if (deployments.length > 8) throw new Error("At most eight asset deployments may be configured");
  const cache = new Map<string, { slice: Slice; until: number }>();
  const retained = new Map<string, { slice: Slice; until: number }>();
  const pending = new Map<string, Promise<Slice>>();
  const visible = new Map<string, readonly string[]>();
  const views = new Map<string, { parts: Slice[]; value: AssetCollection }>();

  /** Adapters return their expected failures, so a source that rejects has a defect. The other sources still answer. */
  const rejected = (source: AssetSource) => (error: unknown) => {
    logger.error("catalog.source.failed", { source, error });
    return unavailable(source);
  };

  async function external(
    deployment: CollectionDeployment,
    { source, scan, deadline, search = "" }: ExternalRead,
  ): Promise<Slice> {
    const approved =
      source === "clanker" && deployment.approvedClanker
        ? withinDeadline(
            deployment.approvedClanker(search || undefined).catch((error: unknown) => {
              logger.warn("catalog.approved.failed", { error });
              return [];
            }),
            deadline,
            [],
          )
        : Promise.resolve([]);
    const visited = new Set<string>(),
      candidates: Candidate[] = [];
    let cursor = none<string>(),
      fetchedAtMs = none<number>();
    let enumeration: AssetSourceHealth["enumeration"] = "partial",
      failure: AssetSourceHealth["reason"] = none();
    for (let page = 0; page < COLLECTION_PROVIDER_PAGE_LIMIT; page++) {
      if (scan.aborted || deadline.aborted) {
        failure = some("upstream-failure");
        break;
      }
      const result = await withinDeadline(
        read(
          source,
          { sources: [source], search, sort: "interleaved-discovery", pageSize: 50, cursor: none() },
          cursor,
        ),
        deadline,
        err({ source, code: "SOURCE_UNAVAILABLE" as const, retryAtMs: none<number>() }),
      );
      if (result.kind === "error") {
        failure = warningReason(result.error);
        break;
      }
      fetchedAtMs = some(result.value.fetchedAtMs);
      candidates.push(...result.value.rows.filter((c) => !search || c.row.identity.address.toLowerCase() === search));
      // Identity rows can still be useful when just one market or supply read failed.
      if (result.value.warning) {
        failure = warningReason(result.value.warning);
        break;
      }
      cursor = result.value.next;
      if (cursor.kind === "none") {
        enumeration = "complete";
        break;
      }
      if (search) break;
      if (visited.has(cursor.value)) {
        failure = some("invalid-data");
        break;
      }
      visited.add(cursor.value);
    }
    const rows: AssetRow[] = [],
      launchHints: LaunchHint[] = [],
      invalid: unknown[] = [];
    for (const candidate of candidates.slice(0, 5000)) {
      try {
        rows.push(normalizeCatalog(candidate.row, deployment.deploymentId, deployment.execution, now()));
        if (candidate.launchHint) launchHints.push(candidate.launchHint);
      } catch (error) {
        invalid.push(error);
      }
    }
    if (invalid.length) {
      failure = some("invalid-data");
      logger.warn("catalog.rows.invalid", { source, count: invalid.length, error: invalid[0] });
    }
    const clankerRanking = source === "clanker" ? rows.map((row) => row.identity.address.toLowerCase()) : undefined;
    const listed = new Set(clankerRanking);
    const approvedRows = await approved;
    const approvedClankerAddresses = approvedRows.map((row) => row.identity.address.toLowerCase());
    rows.push(...approvedRows.filter((row) => !listed.has(row.identity.address.toLowerCase())));
    return {
      rows,
      launchHints,
      clankerRanking,
      approvedClankerAddresses,
      health: {
        source,
        status: failure.kind === "some" ? (rows.length ? "stale" : "unavailable") : "healthy",
        reason: failure,
        fetchedAtMs,
        enumeration: failure.kind === "some" ? "partial" : enumeration,
        refresh: "idle",
      },
    };
  }

  async function refresh(
    deployment: CollectionDeployment,
    source: AssetSource,
    key: string,
    requireHead: boolean,
  ): Promise<Slice> {
    const started = now();
    const scan = AbortSignal.timeout(budgets.scanMs),
      deadline = AbortSignal.timeout(budgets.deadlineMs);
    const valid = (collection: FusionCollection, latest = false) =>
      deployment.validateFusion
        ? withinDeadline(deployment.validateFusion(collection, latest), deadline, false)
        : Promise.resolve(true);
    const current = cache.get(key);
    if (current && current.until > now() && (!current.slice.fusion || (await valid(current.slice.fusion, requireHead))))
      return current.slice;
    const saved = retained.get(key);
    const previous = saved && saved.until > now() ? saved.slice : undefined;
    if (!previous) retained.delete(key);
    let slice: Slice;
    if (source === "fusion") {
      const result = await withinDeadline<Result<FusionCollection, FusionReadError>>(
        deployment.fusion(scan, "registry", visible.get(key)),
        deadline,
        err({ code: "RPC_UNAVAILABLE" }),
      );
      if (result.kind === "ok" && isDeepStrictEqual(result.value.execution, deployment.execution)) {
        const fusion = result.value;
        slice = {
          rows: fusion.rows,
          fusion,
          health: {
            source,
            status: "healthy",
            reason: none(),
            fetchedAtMs: some(fusion.fetchedAtMs),
            enumeration: fusion.enumeration,
            refresh: "idle",
          },
        };
      } else if (
        result.kind === "error" &&
        result.error.code === "RPC_UNAVAILABLE" &&
        previous?.fusion &&
        deployment.validateFusion &&
        (await valid(previous.fusion))
      ) {
        slice = {
          ...previous,
          rows: previous.rows.map((row) => markStale(row, now())),
          health: { ...previous.health, status: "stale", reason: some("upstream-failure"), enumeration: "partial" },
        };
      } else {
        retained.delete(key);
        slice = unavailable(source, result.kind === "ok" || result.error.code === "RPC_INVALID_DATA");
      }
    } else {
      slice = await external(deployment, { source, scan, deadline });
      if (slice.health.status !== "healthy" && previous) {
        const rows = [...slice.rows, ...previous.rows.map((row) => markStale(row, now()))];
        slice = {
          ...slice,
          rows,
          clankerRanking: [...(slice.clankerRanking ?? []), ...(previous.clankerRanking ?? [])],
          health: {
            ...slice.health,
            status: rows.length ? "stale" : "unavailable",
            fetchedAtMs:
              slice.health.fetchedAtMs.kind === "none" ? previous.health.fetchedAtMs : slice.health.fetchedAtMs,
          },
        };
      }
    }
    if (slice.health.status === "healthy") retained.set(key, { slice, until: now() + SOURCE_STALE_RETENTION_MS });
    cache.set(key, {
      slice,
      until: started + (source === "fusion" || slice.health.status !== "healthy" ? REGISTRY_TTL_MS : COLLECTION_TTL_MS),
    });
    return slice;
  }

  function sourceRead(
    deployment: CollectionDeployment,
    source: AssetSource,
    registry?: RegistryRequest,
  ): Promise<Slice> {
    const key = deployment.deploymentId + ":" + source;
    if (source === "fusion" && registry?.visible?.length) visible.set(key, registry.visible);
    const running = pending.get(key);
    if (running) return running;
    const operation = refresh(deployment, source, key, !!registry?.requireHead)
      .catch(rejected(source))
      .finally(() => pending.delete(key));
    pending.set(key, operation);
    return operation;
  }

  return async ({ scope, sources: requested = all, addresses, allowMissingClanker = false, registry }) => {
    const deployment = deployments.find((d) => d.deploymentId === scope.deploymentId && d.chainId === scope.chainId);
    if (!deployment) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    const selected = all.filter((source) => requested.includes(source));
    if (
      !selected.length ||
      (addresses && (!addresses.length || addresses.length > 10 || addresses.some((a) => !/^0x[0-9a-f]{40}$/i.test(a))))
    )
      return err({ code: "INVALID_QUERY" });
    const keys = addresses?.map((a) => a.toLowerCase());
    const stockRoutes: ReturnType<StockRoutes> =
      selected.includes("stocks") && deployment.stockRoutes
        ? withinDeadline(
            deployment.stockRoutes().catch((error: unknown) => {
              logger.error("catalog.stocks.failed", { error });
              return none();
            }),
            AbortSignal.timeout(budgets.deadlineMs),
            none(),
          )
        : Promise.resolve(none());
    const parts: Slice[] = await Promise.all(
      selected.map(async (source) => {
        if (!keys || source === "fusion" || source === "stocks") return sourceRead(deployment, source, registry);
        // Exact lookups can reach beyond ranked discovery. Never enumerate sixteen pages per address.
        const deadline = AbortSignal.timeout(Math.min(12_000, budgets.deadlineMs));
        const slices = await Promise.all(
          keys.map((address) =>
            external(deployment, { source, scan: deadline, deadline, search: address }).catch(rejected(source)),
          ),
        );
        const rows = slices.flatMap((slice) => slice.rows);
        const failed = slices.find((slice) => slice.health.status !== "healthy");
        const health = { ...(failed ?? slices[0]).health, enumeration: "partial" as const };
        if (failed && rows.length) health.status = "stale";
        return {
          rows,
          approvedClankerAddresses: slices.flatMap((slice) => slice.approvedClankerAddresses ?? []),
          launchHints: slices.flatMap((slice) => slice.launchHints ?? []),
          health,
          clankerRanking: slices.flatMap((slice) => slice.clankerRanking ?? []),
        };
      }),
    );
    const view = deployment.deploymentId + ":" + selected.join(",");
    const existing = views.get(view);
    // Requalify observations even inside a source cache TTL; time can make a cached mark stale.
    const sources = parts.map((s) => s.health).sort((a, b) => a.source.localeCompare(b.source));
    if (!(allowMissingClanker && selected.includes("clanker")) && sources.every((s) => s.status === "unavailable"))
      return err({ code: "ASSETS_UNAVAILABLE", sources });
    const rows = parts
      .flatMap((part) => part.rows)
      .filter((row) => !keys || keys.includes(row.identity.address.toLowerCase()));
    const routes = await stockRoutes;
    const normalized = mergeAssets(
      rows.map((row) =>
        qualifyFreshness(
          expireFusionObservations(row, now(), SOURCE_STALE_RETENTION_MS),
          now(),
          deployment.fusionFreshnessMs,
        ),
      ),
    ).map((row) => withStockRoute(row, routes));
    const execution = deployment.execution;
    if (
      normalized.some((row) => !assetRowSchema.safeParse(row).success || !isDeepStrictEqual(row.execution, execution))
    ) {
      return err({ code: "ASSETS_UNAVAILABLE", sources: sources.map((s) => unavailable(s.source, true).health) });
    }
    const registrationPositions = parts.find((s) => s.fusion)?.fusion?.registrationPositions;
    const clankerRanking = [...new Set(parts.find((s) => s.health.source === "clanker")?.clankerRanking)];
    // A source heartbeat advances health metadata independently of row observations.
    const health = sources.map(({ fetchedAtMs, ...state }) => state);
    const dataRevision = createHash("sha256")
      .update(JSON.stringify({ scope, execution, rows: normalized, health, clankerRanking }))
      .digest("hex");
    const value: AssetCollection = {
      requiresRouteProbe: deployment.requiresRouteProbe,
      approvedClankerAddresses: parts.flatMap((s) => s.approvedClankerAddresses ?? []),
      clankerRanking,
      registrationPositions,
      dataRevision,
      rows: normalized,
      sources,
      createdAtMs: now(),
      execution,
    };
    if (keys) {
      value.rows.sort(
        (a, b) => keys.indexOf(a.identity.address.toLowerCase()) - keys.indexOf(b.identity.address.toLowerCase()),
      );
      const hints = parts
        .flatMap((slice) => slice.launchHints ?? [])
        .filter((h) => keys.includes(h.token.toLowerCase()));
      value.launchHints = [...new Map(hints.map((h) => [h.token.toLowerCase(), h])).values()];
    } else {
      if (existing?.value.dataRevision === dataRevision && parts.every((part, index) => part === existing.parts[index]))
        return ok(existing.value);
      views.set(view, { parts, value });
    }
    return ok(value);
  };
}
