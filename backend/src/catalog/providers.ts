import { BASE_CHAIN_ID, CLANKER_TOKENS_URL } from "../config/constants";
import type { RpcRequestSettings } from "../config/env";
import type { Logger } from "../config/logger";
import { createStockReader } from "./cstockMarket";
import { readStockSupply } from "./cstockSupply";
import { isAddress, ZeroAddress } from "ethers";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments";
import {
  catalogRowSchema,
  err,
  none,
  ok,
  some,
  type CatalogQuery,
  type CatalogRow,
  type CatalogSource,
  type ObservationContext,
  type Option,
  type Result,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { decodeClankerIdentity } from "../../../packages/catalog-domain/src/identity";
import { setBounded } from "../boundedMap";
import { readBounded } from "../http/body";

export interface LaunchHint {
  token: string;
  factory: string;
  txHash: string;
}
export interface Candidate {
  launchHint?: LaunchHint;
  row: CatalogRow;
  launchedAtMs: Option<number>;
}
export interface ProviderPage {
  rows: Candidate[];
  next: Option<string>;
  fetchedAtMs: number;
  warning?: SourceWarning;
}
export type ProviderRead = (
  source: CatalogSource,
  query: CatalogQuery,
  cursor: Option<string>,
) => Promise<Result<ProviderPage, SourceWarning>>;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const timestamp = (value: unknown): Option<number> => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? some(parsed) : none();
};
const missing = { status: "unavailable", reason: "not-reported" } as const;
const warning = (
  source: CatalogSource,
  code: SourceWarning["code"] = "SOURCE_INVALID_DATA",
  retryAtMs: Option<number> = none(),
): SourceWarning => ({ source, code, retryAtMs });

/** Reuse the legacy deployment/chain checks, but retain zero values and actual fetch times. */
export function decodeCandidate(
  source: "clanker",
  value: unknown,
  fetchedAtMs: number,
): Result<Candidate, SourceWarning> {
  const input = record(value);
  if (!input) return err(warning(source));
  const decoded = decodeClankerIdentity(value);
  if (decoded.kind === "none") return err(warning(source));
  const identity = decoded.value,
    { address } = identity;
  const market = record(record(input.related)?.market);
  const measuredAtMs = timestamp(market?.marketDataUpdatedAt);
  if (market?.marketDataUpdatedAt != null && measuredAtMs.kind === "none") return err(warning(source));
  for (const hours of [1, 4, 12, 24]) {
    const change = market?.[`priceChangePercent${hours}h`];
    if (change != null && (typeof change !== "number" || !Number.isFinite(change))) return err(warning(source));
  }
  const creatorFields = [input.admin, input.msg_sender];
  for (const creator of creatorFields) {
    if (creator != null && (typeof creator !== "string" || !isAddress(creator))) return err(warning(source));
  }
  const creatorAddress = creatorFields.find(
    (value) => typeof value === "string" && value.toLowerCase() !== ZeroAddress,
  );
  const creator = typeof creatorAddress === "string" ? some(creatorAddress) : none<string>();
  if (measuredAtMs.kind === "some" && measuredAtMs.value > fetchedAtMs + 60_000) return err(warning(source));
  for (const field of ["priceUsd", "volume24h", "marketCap"]) {
    if (market?.[field] != null && number(market[field]) === undefined) return err(warning(source));
  }
  const context: ObservationContext = { source, fetchedAtMs, measuredAtMs, block: none() };
  const price = number(market?.priceUsd);
  const supplyValueUsd = number(market?.marketCap);
  const volume = number(market?.volume24h);
  const launchTime = input.deployed_at;
  const launchedAtMs = timestamp(launchTime);
  if (launchTime != null && (launchedAtMs.kind === "none" || launchedAtMs.value > fetchedAtMs + 60_000))
    return err(warning(source));
  const endMs = measuredAtMs.kind === "some" ? measuredAtMs.value : fetchedAtMs;
  const startMs = Math.max(0, endMs - 86_400_000);
  const interval = {
    startMs:
      launchedAtMs.kind === "some" && launchedAtMs.value > startMs && launchedAtMs.value < endMs
        ? launchedAtMs.value
        : startMs,
    endMs,
    coverage: launchedAtMs.kind === "some" && launchedAtMs.value > startMs ? "partial" : "unknown",
  } as const;
  const stale = measuredAtMs.kind === "some" && measuredAtMs.value + 120_000 < fetchedAtMs;
  const available = <T>(metric: T) =>
    stale && measuredAtMs.kind === "some"
      ? { status: "stale" as const, value: metric, context, staleSinceMs: measuredAtMs.value + 120_000 }
      : { status: "available" as const, value: metric, context };
  const reportedChanges: CatalogRow["reportedChanges"] = [];
  for (const windowHours of [1, 4, 12, 24] as const) {
    const amount = market?.[`priceChangePercent${windowHours}h`];
    if (typeof amount !== "number") continue;
    // Fetch time bounds the age only; it never substitutes for provider measurement time.
    const coverage =
      launchedAtMs.kind === "some" && launchedAtMs.value > endMs - windowHours * 3_600_000 ? "partial" : "unknown";
    reportedChanges.push(available({ windowHours, amount, unit: "percentage-points", coverage }));
  }
  const rawChange = market?.priceChangePercent24h;
  const change = typeof rawChange === "number" && Number.isFinite(rawChange) ? rawChange : undefined;
  const image = input.img_url;
  const logo = typeof image === "string" && /^https?:\/\//.test(image) ? some(image) : none<string>();
  const row = catalogRowSchema.safeParse({
    identity: { chainId: BASE_CHAIN_ID, address },
    execution: { kind: "source-chain" },
    name: identity.name || address,
    symbol: identity.symbol || address.slice(0, 10),
    creator,
    launchedAtMs,
    reportedChanges,
    logoUrl: logo,
    provenance: [source],
    price: price === undefined ? missing : available({ amount: price, unit: "USD" }),
    supplyValueUsd: supplyValueUsd === undefined ? missing : available({ amount: supplyValueUsd, unit: "USD" }),
    volume: volume === undefined || endMs === 0 ? missing : available({ amount: volume, unit: "USD", interval }),
    change:
      change === undefined || endMs === 0
        ? missing
        : available({ amount: change, unit: "percentage-points", interval }),
    supply: missing,
  });
  if (!row.success) return err(warning(source));
  if (typeof input.tx_hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(input.tx_hash)) {
    if (["v0", "v1"].includes(identity.version)) {
      return ok({
        row: row.data,
        launchedAtMs,
        launchHint: { token: address, factory: identity.factory, txHash: input.tx_hash },
      });
    }
  }
  return ok({ row: row.data, launchedAtMs });
}

/** Unsupported deployments are filtered; malformed identities and metrics still fail the page. */
function clankerAdmission(value: unknown, fetchedAtMs: number): Result<boolean, SourceWarning> {
  const row = record(value);
  const validAddress = (value: unknown): value is string =>
    typeof value === "string" && isAddress(value) && value.toLowerCase() !== ZeroAddress;
  if (
    !row ||
    row.chain_id !== BASE_CHAIN_ID ||
    !validAddress(row.contract_address) ||
    !validAddress(row.factory_address) ||
    typeof row.type !== "string" ||
    !row.type.length
  )
    return err(warning("clanker"));
  const related = record(row.related),
    market = record(related?.market);
  if ((row.related != null && !related) || (related?.market != null && !market)) return err(warning("clanker"));
  for (const key of ["priceUsd", "volume24h", "marketCap"]) {
    if (market?.[key] != null && number(market[key]) === undefined) return err(warning("clanker"));
  }
  if (market?.marketDataUpdatedAt != null) {
    const measured = timestamp(market.marketDataUpdatedAt);
    if (measured.kind === "none" || measured.value > fetchedAtMs + 60_000) return err(warning("clanker"));
  }
  if (
    market?.priceChangePercent24h != null &&
    (typeof market.priceChangePercent24h !== "number" || !Number.isFinite(market.priceChangePercent24h))
  )
    return err(warning("clanker"));
  const factory = row.factory_address.toLowerCase();
  return ok(
    BASE_CLANKER_DEPLOYMENTS.some(
      (deployment) => deployment.factory.toLowerCase() === factory && deployment.type === row.type,
    ),
  );
}

interface ProviderEvent {
  source: CatalogSource;
  outcome: "ok" | "coalesced" | SourceWarning["code"];
  cacheHit: boolean;
  coalesced: boolean;
  latencyMs: number;
  ageMs: number;
}
interface CachedBody {
  body: unknown;
  fetchedAtMs: number;
  until: number;
}
const PROVIDER_BODY_LIMIT = 2_000_000;
/** Fixed provider origins, bounded bodies, timeout, cache directives and Retry-After. No browser credentials.
 * The settings name the local fork, which only the stock supply is read from. */
export function createProviderReader(
  config: RpcRequestSettings,
  logger: Logger,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): ProviderRead {
  const observe = (event: ProviderEvent) => logger.debug("catalog.provider.http", { ...event });
  const cache = new Map<string, CachedBody>();
  const pending = new Map<string, Promise<Result<CachedBody, SourceWarning>>>();
  const cooldown = new Map<CatalogSource, SourceWarning>();
  const fetchBody = async (source: CatalogSource, url: string): Promise<Result<CachedBody, SourceWarning>> => {
    try {
      const response = await fetcher(url, {
        headers: { accept: "application/json" },
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const retry = response.headers.get("retry-after");
        const parsed = retry === null ? NaN : /^\d+$/.test(retry) ? now() + Number(retry) * 1000 : Date.parse(retry);
        const failure = warning(
          source,
          response.status === 429 ? "SOURCE_RATE_LIMITED" : "SOURCE_UNAVAILABLE",
          Number.isSafeInteger(parsed) && parsed >= 0 ? some(parsed) : none(),
        );
        if (failure.retryAtMs.kind === "some") cooldown.set(source, failure);
        return err(failure);
      }
      if (!response.body) return err(warning(source));
      const bytes = await readBounded(response.body, PROVIDER_BODY_LIMIT);
      if (bytes.kind === "error") return err(warning(source));
      const body: unknown = JSON.parse(bytes.value.toString("utf8"));
      const control = response.headers.get("cache-control") ?? "";
      const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(control)?.[1];
      const ttl = /no-store|no-cache|private/i.test(control)
        ? 0
        : Math.min(
            60_000,
            maxAge === undefined
              ? 10_000
              : Math.max(0, Number(maxAge) - (number(Number(response.headers.get("age") ?? "0")) ?? 0)) * 1000,
          );
      const result = { body, fetchedAtMs: now(), until: now() + ttl };
      if (ttl > 0) setBounded(cache, url, result, 128);
      return ok(result);
    } catch (error) {
      return err(warning(source, error instanceof SyntaxError ? "SOURCE_INVALID_DATA" : "SOURCE_UNAVAILABLE"));
    }
  };
  const read = (source: CatalogSource, url: string): Promise<Result<CachedBody, SourceWarning>> => {
    const paused = cooldown.get(source);
    if (paused?.retryAtMs.kind === "some" && paused.retryAtMs.value > now()) return Promise.resolve(err(paused));
    cooldown.delete(source);
    const cached = cache.get(url);
    if (cached && cached.until > now()) {
      observe({
        source,
        outcome: "ok",
        cacheHit: true,
        coalesced: false,
        latencyMs: 0,
        ageMs: Math.max(0, now() - cached.fetchedAtMs),
      });
      return Promise.resolve(ok(cached));
    }
    const running = pending.get(url);
    if (running) {
      observe({ source, outcome: "coalesced", cacheHit: false, coalesced: true, latencyMs: 0, ageMs: 0 });
      return running;
    }
    if (pending.size >= 24) return Promise.resolve(err(warning(source, "SOURCE_RATE_LIMITED", some(now() + 1000))));
    const startedAtMs = now();
    const operation = (async (): Promise<Result<CachedBody, SourceWarning>> => {
      const result = await fetchBody(source, url);
      pending.delete(url);
      observe({
        source,
        outcome: result.kind === "ok" ? "ok" : result.error.code,
        cacheHit: false,
        coalesced: false,
        latencyMs: Math.max(0, now() - startedAtMs),
        ageMs: 0,
      });
      return result;
    })();
    pending.set(url, operation);
    return operation;
  };
  const stocks = createStockReader(
    (url) => read("stocks", url),
    () => readStockSupply(config, fetcher, now),
    now,
  );
  return async (source, query, cursor) => {
    if (source === "stocks") return cursor.kind === "some" ? err(warning(source)) : stocks();
    const params = new URLSearchParams({
      chainId: String(BASE_CHAIN_ID),
      type: "all",
      includeMarket: "true",
      includeUser: "true",
      limit: "20",
      sortBy: query.sort === "newest" ? "deployed-at" : "trending",
      sort: "desc",
    });
    if (query.search) params.set("q", query.search);
    if (cursor.kind === "some") params.set("cursor", cursor.value);
    const url = `${CLANKER_TOKENS_URL}?${params}`;
    const result = await read(source, url);
    if (result.kind === "error") return result;
    const body = record(result.value.body),
      values = body?.data;
    if (!body || !Array.isArray(values) || values.length > 20 || body.incomplete === true || body.partial === true)
      return err(warning(source));
    const next = body.cursor;
    if (
      next != null &&
      (typeof next !== "string" || !next || next.length > 4096 || (cursor.kind === "some" && next === cursor.value))
    )
      return err(warning(source));
    const rows: Candidate[] = [];
    for (const value of values) {
      const admission = clankerAdmission(value, result.value.fetchedAtMs);
      if (admission.kind === "error") return admission;
      if (!admission.value) continue;
      const decoded = decodeCandidate(source, value, result.value.fetchedAtMs);
      if (decoded.kind === "error") return decoded;
      rows.push(decoded.value);
    }
    return ok({ rows, next: typeof next === "string" ? some(next) : none(), fetchedAtMs: result.value.fetchedAtMs });
  };
}
