import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { assetRowSchema, err, none, ok, some, type AssetLoadError, type AssetLoadQuery, type AssetRow, type AssetSourceHealth, type CatalogSource, type ExecutionContext, type Result } from "@fusion/catalog-contracts";
import { createProviderReader, type ProviderRead, type Candidate } from "../catalog/providers";
import { normalizeCatalog, mergeAssets, qualifyFreshness, markStale } from "./normalize";
import type { FusionRead, FusionReadError, FusionCollection } from "./fusion";
export interface AssetCollection { clankerRanking?: string[]; dataRevision: string; rows: AssetRow[]; sources: AssetSourceHealth[]; createdAtMs: number; execution: ExecutionContext; }
export interface CollectionDeployment { deploymentId: string; chainId: 8453; execution: ExecutionContext; fusion: FusionRead; validateFusion?: (collection: FusionCollection) => Promise<boolean>; }
export type CollectionRead = (scope: AssetLoadQuery["scope"]) => Promise<Result<AssetCollection, AssetLoadError>>;
export const COLLECTION_TTL_MS = 15_000;
export const SOURCE_STALE_RETENTION_MS = 300_000;
export const COLLECTION_PROVIDER_PAGE_LIMIT = 16;
export const COLLECTION_SCAN_BUDGET_MS = 20_000;
export const COLLECTION_DEADLINE_MS = 35_000;
/** Stop waiting at the deadline; adapters also receive a budget to stop scheduling work. */
function withinDeadline<T>(operation: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve, reject) => {
    const aborted = () => resolve(fallback);
    signal.addEventListener("abort", aborted, { once: true });
    void operation.then(value => { signal.removeEventListener("abort", aborted); resolve(value); }, error => { signal.removeEventListener("abort", aborted); reject(error); });
  });
}
/** One bounded materialization per configured deployment, independent of view/filter/page. */
export function createAssetCollection(deployments: readonly CollectionDeployment[], read: ProviderRead = createProviderReader(), now: () => number = Date.now, budgets = { scanMs: COLLECTION_SCAN_BUDGET_MS, deadlineMs: COLLECTION_DEADLINE_MS }): CollectionRead {
  if (deployments.length > 8) throw new Error("At most eight asset deployments may be configured");
  const cache = new Map<string, { collection: AssetCollection; fusion: FusionCollection | undefined }>();
  const previousSources = new Map<string, { candidates: Candidate[]; fetchedAtMs: number; retainedAtMs: number }>();
  const pending = new Map<string, Promise<Result<AssetCollection, AssetLoadError>>>();
  return async scope => {
    const deployment = deployments.find(d => d.deploymentId === scope.deploymentId && d.chainId === scope.chainId);
    if (!deployment) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    const running = pending.get(deployment.deploymentId); if (running) return running;
    const operation = (async (): Promise<Result<AssetCollection, AssetLoadError>> => {
      const scan = AbortSignal.timeout(budgets.scanMs), deadline = AbortSignal.timeout(budgets.deadlineMs);
      const cached = cache.get(deployment.deploymentId);
      if (cached && now() - cached.collection.createdAtMs < COLLECTION_TTL_MS) {
        const valid = !cached.fusion || !deployment.validateFusion || await withinDeadline(
          deployment.validateFusion(cached.fusion).catch(() => false), deadline, false);
        if (valid) return ok(cached.collection);
        cache.delete(deployment.deploymentId);
      }
      const fusionPromise = withinDeadline<Result<FusionCollection, FusionReadError>>(deployment.fusion(scan), deadline, err({ code: "RPC_UNAVAILABLE" }));
      const providerResultsPromise = Promise.all((["clanker", "bankr", "stocks"] as const).map(async (source: CatalogSource) => {
        let cursor = none<string>(), fetchedAtMs = none<number>();
        const visited = new Set<string>(), candidates: Candidate[] = [];
        let enumeration: AssetSourceHealth["enumeration"] = "partial", failure: AssetSourceHealth["reason"] = none();
        for (let page = 0; page < COLLECTION_PROVIDER_PAGE_LIMIT; page++) {
          if (scan.aborted) { failure = some("upstream-failure"); break; }
          const result = await withinDeadline(read(source, { sources: [source], search: "", sort: "interleaved-discovery", pageSize: 50, cursor: none() }, cursor), deadline,
            err({ source, code: "SOURCE_UNAVAILABLE" as const, retryAtMs: none<number>() }));
          if (result.kind === "error") { failure = some(result.error.code === "SOURCE_INVALID_DATA" ? "invalid-data" : result.error.code === "SOURCE_RATE_LIMITED" ? "rate-limited" : "upstream-failure"); break; }
          fetchedAtMs = some(result.value.fetchedAtMs);
          candidates.push(...result.value.rows);
          cursor = result.value.next;
          if (cursor.kind === "none") { enumeration = "complete"; break; }
          if (visited.has(cursor.value)) { failure = some("invalid-data"); break; }
          visited.add(cursor.value);
        }
        return { source, candidates, fetchedAtMs, enumeration, failure };
      }));
      const [freshFusion, providerResults] = await Promise.all([fusionPromise, providerResultsPromise]);
      let fusion = freshFusion;
      let fusionStale = false;
      if (freshFusion.kind === "error" && freshFusion.error.code !== "BLOCK_REPLACED" && cached?.fusion && deployment.validateFusion &&
          now() - cached.fusion.fetchedAtMs < SOURCE_STALE_RETENTION_MS &&
          await withinDeadline(deployment.validateFusion(cached.fusion).catch(() => false), deadline, false)) {
        fusion = ok({ ...cached.fusion, rows: cached.fusion.rows.map(row => markStale(row, now())), enumeration: "partial" });
        fusionStale = true;
      }
      // Provider observations keep their original context even when used in a fork-scoped collection.
      const execution = fusion.kind === "ok" ? fusion.value.execution : deployment.execution;
      let clankerRanking: string[] = [];
      const rows: AssetRow[] = [], sources: AssetSourceHealth[] = [];
      if (fusion.kind === "ok") {
        rows.push(...fusion.value.rows);
        sources.push({ source: "fusion", status: fusionStale ? "stale" : "healthy", reason: fusionStale ? some("upstream-failure") : none(), fetchedAtMs: some(fusion.value.fetchedAtMs), enumeration: fusion.value.enumeration, refresh: "idle" });
      } else sources.push({ source: "fusion", status: "unavailable", reason: some(fusion.error.code === "RPC_INVALID_DATA" ? "invalid-data" : "upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" });
      for (const result of providerResults) {
        let failure = result.failure;
        const sourceKey = `${deployment.deploymentId}:${result.source}`;
        const previous = previousSources.get(sourceKey);
        if (previous && now() - previous.retainedAtMs >= SOURCE_STALE_RETENTION_MS) previousSources.delete(sourceKey);
        const usable: Candidate[] = [], sourceRows: AssetRow[] = [];
        for (const candidate of result.candidates.slice(0, 5000)) {
          const normalized = (() => { try { return normalizeCatalog(candidate.row, deployment.deploymentId, execution, now()); } catch { return undefined; } })();
          if (normalized) { sourceRows.push(normalized); usable.push(candidate); } else failure = some("invalid-data");
        }
        let fetchedAtMs = result.fetchedAtMs;
        if (failure.kind === "some") {
          const retained = previousSources.get(sourceKey);
          if (retained) {
            for (const candidate of retained.candidates) {
              sourceRows.push(markStale(normalizeCatalog(candidate.row, deployment.deploymentId, execution, now()), now()));
            }
            if (fetchedAtMs.kind === "none") fetchedAtMs = some(retained.fetchedAtMs);
          }
        } else if (fetchedAtMs.kind === "some") {
          previousSources.set(sourceKey, { candidates: structuredClone(usable), fetchedAtMs: fetchedAtMs.value, retainedAtMs: now() });
        }
        if (result.source === "clanker") clankerRanking = [...new Set(sourceRows.map(row => row.identity.address.toLowerCase()))];
        rows.push(...sourceRows);
        sources.push({ source: result.source, status: failure.kind === "some" ? sourceRows.length ? "stale" : "unavailable" : "healthy", reason: failure, fetchedAtMs,
          enumeration: failure.kind === "some" ? "partial" : result.enumeration, refresh: "idle" });
      }
      sources.sort((a, b) => a.source.localeCompare(b.source));
      if (sources.every(s => s.status === "unavailable") && rows.length === 0) return err({ code: "ASSETS_UNAVAILABLE", sources });
      const normalized = mergeAssets(rows.map(row => qualifyFreshness(row, now())));
      if (normalized.some(row => !assetRowSchema.safeParse(row).success || !isDeepStrictEqual(row.execution, execution))) return err({ code: "ASSETS_UNAVAILABLE", sources: sources.map(s => ({ ...s, status: "unavailable", reason: some("invalid-data") })) });
      const createdAtMs = now();
      const dataRevision = createHash("sha256").update(JSON.stringify({ scope, rows: normalized, sources, clankerRanking })).digest("hex");
      const collection = { clankerRanking, dataRevision, rows: normalized, sources, createdAtMs, execution };
      cache.set(deployment.deploymentId, { collection, fusion: fusion.kind === "ok" ? fusion.value : undefined });
      return ok(collection);
    })();
    pending.set(deployment.deploymentId, operation);
    try { return await operation; } finally { pending.delete(deployment.deploymentId); }
  };
}
