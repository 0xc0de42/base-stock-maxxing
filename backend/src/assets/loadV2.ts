import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ASSET_BOOTSTRAP_PAGES,
  ASSET_DESTINATIONS,
  DISCOVER_TICKER_SIZE,
  assetDestinationQuery,
  decodeAssetLoadRequestV2,
  decodeAssetLoadWireHttpResponseV2,
  err,
  none,
  ok,
  some,
  type AssetDestination,
  type AssetLoadError,
  type AssetLoadQuery,
  type AssetLoadRequestV2,
  type AssetLoadWireHttpResponseV2,
  type AssetLoadWireResponseV2,
  type AssetRow,
  type Result,
} from "@fusion/catalog-contracts";
import { setBounded } from "../boundedMap";
import type { Logger } from "../config/logger";
import { withinTimeout } from "../deadline";
import type { CollectionRead } from "./collection";
import { discoverTotals } from "./discoverTotals";
import { failure, readAssetView, SNAPSHOT_TTL_MS, stillEligible } from "./load";
import { assetsUnavailable } from "./sourceHealth";
import {
  anchorPage,
  createSnapshotStore,
  cursorPage,
  orderRevision,
  pages,
  rowRefs,
  stale,
  type SavedSnapshot,
} from "./loadSnapshots";

const REPLY_BYTES = 8_000_000;
const HYDRATION_LIMIT = 16;
const RETRY_MS = 1_000;
type Scope = AssetLoadQuery["scope"];
type Bootstrap = Extract<AssetLoadWireResponseV2, { kind: "bootstrap" | "hydrate" }>;
type Destination = Bootstrap["destinations"][AssetDestination];
interface BootstrapJob {
  token: string;
  issued: boolean;
  scope: Scope;
  expiresAtMs: number;
  deadline: number;
  results: Map<AssetDestination, Result<SavedSnapshot, AssetLoadError>>;
  ready: Promise<void>;
}

function reply(body: AssetLoadWireResponseV2): AssetLoadWireHttpResponseV2 {
  const decoded = decodeAssetLoadWireHttpResponseV2({ status: 200, body });
  if (decoded.kind === "error" || Buffer.byteLength(JSON.stringify(body)) > REPLY_BYTES) {
    return failure(
      assetsUnavailable(
        "query" in body ? body.query.filters.sources : assetDestinationQuery(body.scope, "all").filters.sources,
        "invalid-data",
      ),
    );
  }
  return decoded.value;
}

function select(rows: AssetRow[], addresses: string[]): AssetRow[] {
  const byAddress = new Map(rows.map((row) => [row.identity.address.toLowerCase(), row]));
  return addresses.flatMap((address) => byAddress.get(address.toLowerCase()) ?? []);
}

interface AssetLoadOptions {
  logger: Logger;
  now?: () => number;
  budgets?: { readinessMs: number; deadlineMs: number };
  session?: ReturnType<typeof createLoadSession>;
}

/** Shared cursor state contains no database handles or request-scoped readers. */
export function createLoadSession(now: () => number = Date.now) {
  return {
    epoch: randomUUID(),
    sequence: 0,
    snapshots: createSnapshotStore(now),
    jobs: new Map<string, BootstrapJob>(),
  };
}

/** Public read-only operations. Each server incarnation has independent revision ordering and cursor capabilities. */
export function createAssetLoadServiceV2(
  read: CollectionRead,
  {
    logger,
    now = Date.now,
    budgets = { readinessMs: 2_000, deadlineMs: 35_000 },
    session = createLoadSession(now),
  }: AssetLoadOptions,
) {
  const { epoch, snapshots, jobs } = session;
  const inFlight = new Map<string, ReturnType<CollectionRead>>();
  const collect: CollectionRead = (request) => {
    const { scope, sources, addresses, registry } = request;
    // Listed one by one, so the key doesn't depend on the order a caller writes the fields in.
    const key = JSON.stringify([scope, sources, addresses, registry]);
    const running = inFlight.get(key);
    if (running) return running;
    const fallback = err(assetsUnavailable(sources ?? assetDestinationQuery(scope, "all").filters.sources));
    if (inFlight.size >= 64) return Promise.resolve(fallback);
    const work = withinTimeout(
      Promise.resolve()
        .then(() => read(request))
        .catch((error: unknown) => {
          // The collection returns its expected failures, so one that rejects has a defect.
          logger.error("catalog.collection.failed", { error });
          return fallback;
        }),
      budgets.deadlineMs,
      fallback,
    ).finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  };

  function start(scope: Scope): BootstrapJob {
    for (const job of jobs.values()) {
      if (job.results.size < ASSET_DESTINATIONS.length && job.deadline > now() && isDeepStrictEqual(job.scope, scope))
        return job;
    }
    const job: BootstrapJob = {
      token: randomUUID(),
      scope,
      issued: false,
      results: new Map(),
      ready: Promise.resolve(),
      deadline: now() + budgets.deadlineMs,
      expiresAtMs: now() + SNAPSHOT_TTL_MS,
    };
    setBounded(jobs, job.token, job, HYDRATION_LIMIT);
    job.ready = Promise.all(
      ASSET_DESTINATIONS.map(async (name) => {
        const query = assetDestinationQuery(scope, name);
        const result = await readAssetView(collect, query, { requireHead: true });
        if (!jobs.has(job.token) || job.results.has(name)) return;
        job.results.set(
          name,
          now() >= job.deadline
            ? err(assetsUnavailable(query.filters.sources))
            : result.kind === "error"
              ? result
              : snapshots.save(result.value),
        );
      }),
    ).then(() => undefined);
    return job;
  }

  async function bootstrap(request: Extract<AssetLoadRequestV2, { kind: "bootstrap" | "hydrate" }>, sequence: number) {
    const { scope, kind } = request;
    const job = kind === "bootstrap" ? start(scope) : jobs.get(request.token);
    if (!job || !isDeepStrictEqual(job.scope, scope)) return failure(stale);
    if (kind === "bootstrap") await withinTimeout(job.ready, budgets.readinessMs, undefined);
    if (now() >= job.deadline)
      for (const name of ASSET_DESTINATIONS) {
        if (!job.results.has(name))
          job.results.set(name, err(assetsUnavailable(assetDestinationQuery(scope, name).filters.sources)));
      }
    if (
      job.results.size === ASSET_DESTINATIONS.length &&
      [...job.results.values()].every((r) => r.kind === "error" && r.error.code === "UNSUPPORTED_DEPLOYMENT")
    ) {
      jobs.delete(job.token);
      return failure({ code: "UNSUPPORTED_DEPLOYMENT" });
    }
    const dictionary: Record<string, AssetRow> = {};
    const get = async (name: AssetDestination): Promise<Destination> => {
      const result = job.results.get(name);
      if (!result) return { status: "pending" };
      if (result.kind === "error") return { status: "failed", error: result.error };
      const query = assetDestinationQuery(scope, name);
      const snapshot = snapshots.get(result.value.id, query);
      if (!snapshot || !(await stillEligible(snapshot, collect)) || snapshots.get(result.value.id, query) !== snapshot)
        return { status: "failed", error: stale };
      const { sources } = result.value;
      const batch = pages(snapshot, { start: 0, count: ASSET_BOOTSTRAP_PAGES[query.view], dictionary, sources });
      return batch.kind === "ok"
        ? { status: "ready", snapshot: batch.value }
        : { status: "failed", error: batch.error };
    };
    const [discover, all, trending, clanker, stocks, fusion] = await Promise.all([
      get("discover"),
      get("all"),
      get("trending"),
      get("clanker"),
      get("stocks"),
      get("fusion"),
    ]);
    const destinations = { discover, all, trending, clanker, stocks, fusion, selected: { status: "local" as const } };
    // A source may finish while another snapshot awaits its eligibility check.
    if (
      kind === "hydrate" &&
      ASSET_DESTINATIONS.some((name) => {
        const destination = destinations[name];
        return destination.status === "failed" && destination.error.code === "STALE_CURSOR";
      })
    )
      return failure(stale);
    const pending = ASSET_DESTINATIONS.some((name) => destinations[name].status === "pending");
    // Retain completed jobs only if a hydration token has actually been issued.
    if (pending) job.issued = true;
    if (!job.issued) jobs.delete(job.token);
    return reply({
      version: 2,
      kind,
      scope,
      epoch,
      sequence,
      destinations,
      dictionary,
      hydration: pending ? some({ token: job.token, expiresAtMs: job.expiresAtMs, retryAfterMs: RETRY_MS }) : none(),
    });
  }

  return async (input: unknown): Promise<AssetLoadWireHttpResponseV2> => {
    const decoded = decodeAssetLoadRequestV2(input);
    if (decoded.kind === "error") return failure({ code: "INVALID_QUERY" });
    snapshots.prune();
    for (const [id, job] of jobs) if (job.expiresAtMs <= now()) jobs.delete(id);
    const request = decoded.value;
    const common = {
      version: 2 as const,
      scope: "query" in request ? request.query.scope : request.scope,
      epoch,
      sequence: ++session.sequence,
    };
    if (request.kind === "bootstrap" || request.kind === "hydrate") return bootstrap(request, common.sequence);
    if (request.kind === "totals") {
      const view = await readAssetView(collect, assetDestinationQuery(request.scope, "discover"));
      if (view.kind === "error") return failure(view.error);
      const { rows, sources, execution } = view.value;
      return reply({
        ...common,
        kind: "totals",
        sources,
        execution,
        totals: discoverTotals(
          rows,
          sources.every((source) => source.status !== "unavailable" && source.enumeration === "complete"),
        ),
      });
    }
    if (request.kind === "lookup") {
      // A just-mined vault can be absent from a still-canonical cached registry.
      const read = await collect({
        scope: request.scope,
        addresses: request.addresses,
        registry: { requireHead: true },
      });
      if (read.kind === "error") return failure(read.error);
      const { rows, sources, execution, launchHints } = read.value;
      const requested = new Set(request.addresses.map((address) => address.toLowerCase()));
      return reply({
        ...common,
        kind: "lookup",
        rows: select(rows, request.addresses),
        sources,
        execution,
        ...(launchHints ? { launchHints: launchHints.filter((hint) => requested.has(hint.token.toLowerCase())) } : {}),
      });
    }
    const { query } = request;
    const dictionary: Record<string, AssetRow> = {};
    if (request.kind === "continue" || request.kind === "check") {
      const snapshot = snapshots.get(request.snapshotId, query);
      if (!snapshot) return failure(stale);
      if (request.kind === "continue") {
        const start = cursorPage(snapshot, request.cursor);
        if (start.kind === "error") return failure(start.error);
        if (!(await stillEligible(snapshot, collect)) || snapshots.get(request.snapshotId, query) !== snapshot)
          return failure(stale);
        const batch = pages(snapshot, { start: start.value, count: request.count, dictionary });
        return batch.kind === "error"
          ? failure(batch.error)
          : reply({ ...common, kind: "continue", dictionary, snapshot: batch.value });
      }
      const previous = snapshot.watch.get(request.dataRevision);
      if (request.orderRevision !== snapshot.orderRevision || !previous) return failure(stale);
      const ticker = request.ticker;
      if (
        ticker?.addresses.some(
          (address, i) => snapshot.rows[i]?.identity.address.toLowerCase() !== address.toLowerCase(),
        )
      )
        return failure(stale);
      const addresses = ticker ? [...request.addresses, ...ticker.addresses] : request.addresses;
      const originals = select(snapshot.rows, addresses);
      if (originals.length !== addresses.length) return failure(stale);
      const current = await readAssetView(collect, query, { visible: addresses });
      if (current.kind === "error") return failure(snapshot.eligibilityRevision === undefined ? current.error : stale);
      if (current.value.eligibilityRevision !== snapshot.eligibilityRevision) return failure(stale);
      const { execution, sources } = current.value;
      if (!isDeepStrictEqual(snapshot.execution, execution) || snapshots.get(request.snapshotId, query) !== snapshot)
        return failure(stale);
      const order = orderRevision(current.value);
      const selected = select(current.value.rows, addresses);
      const changes = snapshot.watch.compare(previous, originals, selected, ticker);
      if (changes.kind === "error") return failure(changes.error);
      const { rows, dataRevision } = changes.value;
      const status = order !== snapshot.orderRevision ? "replacement" : rows.length ? "metrics" : "unchanged";
      return reply({
        ...common,
        kind: "check",
        query,
        snapshotId: request.snapshotId,
        execution,
        dataRevision,
        orderRevision: order,
        sources,
        status,
        rows,
      });
    }
    const view = await readAssetView(collect, query, { requireHead: true });
    if (view.kind === "error") return failure(view.error);
    const saved = snapshots.save(view.value);
    if (saved.kind === "error") return failure(saved.error);
    const snapshot = snapshots.get(saved.value.id, query);
    if (!snapshot) return failure(stale);
    const start = request.kind === "refresh" ? anchorPage(snapshot, request.anchors) : ok(0);
    if (start.kind === "error") return failure(start.error);
    const count = request.kind === "refresh" ? 1 : ASSET_BOOTSTRAP_PAGES[query.view];
    const tickerRefs =
      request.kind === "refresh" && request.includeTicker && start.value > 0
        ? rowRefs(snapshot, snapshot.rows.slice(0, DISCOVER_TICKER_SIZE), dictionary)
        : undefined;
    const batch = pages(snapshot, { start: start.value, count, dictionary, sources: saved.value.sources });
    if (batch.kind === "error") return failure(batch.error);
    return reply({
      ...common,
      kind: request.kind,
      dictionary,
      snapshot: batch.value,
      ...(tickerRefs ? { tickerRefs } : {}),
    });
  };
}
export type AssetLoadServiceV2 = ReturnType<typeof createAssetLoadServiceV2>;
