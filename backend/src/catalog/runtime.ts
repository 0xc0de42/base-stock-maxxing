import type { StageMaintenance } from "./maintenance";
import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import {
  err,
  none,
  ok,
  some,
  type Option,
  type Result,
  type RouteRequest,
  type RouteStatus,
} from "@fusion/catalog-contracts";
import {
  baseRpc,
  openClankerIndex,
  startClankerWorker,
  startPairBackfill,
  type ClankerReader,
  type IndexError,
} from "./indexer";
import { indexStartBlock, type IndexStartError } from "./indexer/startBlock";
import { approvedLaunches, startApprovedIngestion } from "./approvedLaunches";
import { priorityLaunches, providerPageRotation } from "./priorityLaunches";
import { localRouteService, type RouteService, type RouteStartError } from "./trading-routes/service";
import { approvedRoutes, savedPasses } from "./trading-routes/approvedRoutes";
import { startRouteSweep, type RouteCandidates } from "./trading-routes/sweep";

export interface IndexedCatalog {
  reader: ClankerReader;
  prioritize(token: string): Promise<void>;
  check(request: RouteRequest): Promise<RouteStatus>;
  eligibleRoutes?(deploymentId: string | undefined, hints?: readonly string[]): Promise<RouteCandidates>;
  routeCandidates?(deploymentId?: string): RouteCandidates;
  prioritizeRoutes?(addresses: readonly string[], deploymentId: string): void;
  stop(): Promise<void>;
}

/** Why the launch index can't start. The start of the process fails with this code. */
type CatalogStartError = "RPC_URL_INVALID" | IndexStartError["code"] | "INDEX_OPEN_FAILED" | RouteStartError;

/** The log field for what a failure threw, when its code has one. */
const causeOf = (error: IndexError) => ("cause" in error ? { error: error.cause } : {});

/** Source-chain evidence is scoped to the verified fork pin. Without an index file there is no launch index. */
export async function startIndexedCatalog(
  config: BackendEnv,
  pin: BasePin,
  logger: Logger,
  { from, maintenance }: { from: Option<number>; maintenance?: StageMaintenance },
): Promise<Result<Option<IndexedCatalog>, CatalogStartError>> {
  const path = config.CLANKER_INDEX_FILE;
  if (!path) return ok(none());
  if (!localRpc(config.RPC_URL)) return err("RPC_URL_INVALID");
  const rpc = baseRpc(config, pin);
  const start = indexStartBlock(from, pin.blockNumber);
  if (start.kind === "error") return err(start.error.code);
  const approved = approvedLaunches(pin.blockNumber);
  const result = openClankerIndex(path === ":memory:" ? path : path + "." + pin.blockHash, start.value, approved);
  if (result.kind === "error") {
    logger.error("catalog.index.open.failed", { code: result.error.code, ...causeOf(result.error) });
    return err("INDEX_OPEN_FAILED");
  }
  const index = result.value;
  const priority = priorityLaunches(index, rpc);
  const registration = await localRouteService(config, pin, logger, { lookup: priority.exact });
  if (registration.kind === "error") return registration;
  const routes = registration.value.kind === "some" ? registration.value.value : undefined;
  const errors = new Map<string, number>();
  function report(error: IndexError, source = "priority") {
    const key = source + ":" + error.code;
    const now = Date.now();
    if ((errors.get(key) ?? 0) > now) return;
    errors.set(key, now + 60_000);
    logger.warn("catalog.index.retry", { code: error.code, source, ...causeOf(error) });
  }
  const worker = startClankerWorker(index, rpc, (error) => report(error, "history"), maintenance);
  const ingestion = startApprovedIngestion(index, {
    rpc,
    approved,
    onError: (error) => report(error, "approved"),
    maintenance,
  });
  const pairs = startPairBackfill(index, rpc, (error) => report(error, "pairs"), maintenance);
  async function startSweep(service: RouteService) {
    const onError = (error: IndexError) => report(error, "routes");
    const store = index.routePasses(service.deploymentId);
    const saved = await savedPasses(store, service.reads.onChain);
    if (saved.kind === "error") onError(saved.error);
    return startRouteSweep(index.reader, {
      reads: service.reads,
      onError,
      maintenance,
      approved: approvedRoutes(
        approved.map((launch) => launch.token),
        saved.kind === "ok" ? saved.value : [],
        store,
        onError,
      ),
    });
  }
  const sweep = routes && (await startSweep(routes));
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> = Promise.resolve();
  const cursors = new Map<"recent" | "oldest", Option<string>>();
  const rotation = providerPageRotation(start.value);
  let turn = 0;
  async function refresh() {
    const kind = rotation[turn++ % rotation.length];
    const cursor = kind === "trending" ? none<string>() : (cursors.get(kind) ?? none<string>());
    const page = await priority.ingest({ kind, cursor });
    if (stopped) return;
    if (page.kind === "error") {
      report(page.error);
      if (kind !== "trending" && page.error.code === "INVALID_RESPONSE") cursors.delete(kind);
    } else if (kind !== "trending") cursors.set(kind, page.value);
    schedule(maintenance ? 90_000 : page.kind === "error" ? 30_000 : 10_000);
  }
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref();
  }
  function run() {
    active = (
      maintenance
        ? maintenance.tryRun(refresh).then((ran) => {
            if (!ran) schedule(5_000);
          })
        : refresh()
    ).catch((cause: unknown) => {
      report({ code: "UNEXPECTED", cause });
      schedule(30_000);
    });
  }
  if (maintenance) schedule(25_000);
  else run();
  const catalog: IndexedCatalog = {
    reader: index.reader,
    async eligibleRoutes(deploymentId, hints) {
      return sweep && (deploymentId === undefined || routes?.deploymentId === deploymentId)
        ? sweep.current(hints)
        : { block: none(), addresses: [] };
    },
    routeCandidates:
      sweep &&
      ((deploymentId) =>
        deploymentId === undefined || deploymentId === routes?.deploymentId
          ? sweep.candidates()
          : { block: none(), addresses: [] }),
    prioritizeRoutes(addresses, deploymentId) {
      if (deploymentId === routes?.deploymentId) sweep?.prioritize(addresses);
    },
    async prioritize(token) {
      if (stopped) return;
      const result = await priority.exact(token);
      if (result.kind === "error") report(result.error);
      else if (result.value.kind === "some") sweep?.prioritize([result.value.value.token], "exact");
    },
    async check(request) {
      if (!routes || stopped) return { status: "unavailable", reason: "REGISTRATION_DISABLED" };
      return routes.check(request);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await Promise.all([worker.stop(), ingestion.stop(), pairs.stop(), active, routes?.stop(sweep?.stop())]);
      await priority.drain();
      const closed = index.close();
      if (closed.kind === "error") report(closed.error);
    },
  };
  return ok(some(catalog));
}
