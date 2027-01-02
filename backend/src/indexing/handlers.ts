import { isDeepStrictEqual } from "node:util";
import { err, none, ok, some, type RouteRequest, type RouteStatus } from "@fusion/catalog-contracts";
import listing from "../catalog/cstockListing.json" with { type: "json" };
import type { FusionHandlers } from "../http/fusion.js";
import type { ExpectedDeployment } from "./config.js";
import { transaction, type Store } from "./database.js";
import type { IndexedContext, IndexedFeatures } from "./features.js";
import type { ForkClient } from "./fork-client.js";
import { jobProgress, verifiedHead, type IndexedStatus } from "./health.js";
import { routeProgress } from "./launches.js";
import { routeStatus, selectRoute, updateVerifier } from "./routes/status.js";

const stocks = new Set(listing.stocks.map(({ address }) => address.toLowerCase()));
const indexing = { status: "retry", reason: "INDEXING" } as const;
const unavailable = { status: "unavailable", reason: "INDEX_UNAVAILABLE" } as const;

export async function refreshVerifier(context: IndexedContext, client: ForkClient): Promise<boolean> {
  if (context.fork.profile === "demo") return false;
  const readiness = await client.readiness(context.fork, context.store.signal);
  const result = await updateVerifier(
    context.store,
    context.fork,
    readiness.kind === "ok" ? some(readiness.value) : none(),
  );
  return result.kind === "ok" && readiness.kind === "ok";
}

export async function registerChecked(
  context: IndexedContext,
  expected: ExpectedDeployment,
  launcher: ForkClient,
  request: RouteRequest,
  authorize: (digest: string, expiresAtMs: number) => Promise<boolean>,
): Promise<RouteStatus> {
  if (stocks.has(request.token.toLowerCase())) return { status: "unavailable", reason: "UNSUPPORTED_CURRENCY" };
  const selected = await selectRoute(context.store, request);
  if (selected.kind === "error") return selected.error;
  const evidence = selected.value;
  const latest = await verifiedHead(context.store, expected);
  if (
    latest.kind === "error" ||
    !latest.value.capabilities.routeRegistration ||
    !isDeepStrictEqual(context.fork, evidence.fork) ||
    !isDeepStrictEqual(latest.value.context.fork, evidence.fork) ||
    evidence.token !== request.token.toLowerCase() ||
    evidence.expiresAtMs <= Date.now() ||
    context.store.signal.aborted
  )
    return indexing;
  if (!(await authorize(evidence.digest, evidence.expiresAtMs))) return { ...indexing, submission: "not_attempted" };
  return launcher.register(evidence, context.store.signal);
}

export function indexedHandlers(
  store: Store,
  catalog: Store,
  expected: ExpectedDeployment,
  features: IndexedFeatures,
  launcher: ForkClient,
): FusionHandlers {
  const current = (signal: AbortSignal) =>
    verifiedHead({ ...store, signal: AbortSignal.any([signal, store.signal]) }, expected);

  function assets(operation: "catalog" | "load" | "trending") {
    return async (request: Request) => {
      const head = await current(request.signal);
      if (head.kind === "error") return Response.json({ code: head.error.code }, { status: 503 });
      return features.assets({ ...head.value.context, catalog }, operation, request);
    };
  }

  const handlers: FusionHandlers = {
    async status(signal, detail) {
      const head = await current(signal);
      if (head.kind === "error") return head;
      const { runtime, indexGeneration, coverage, capabilities, context } = head.value;
      const status = { runtime, indexGeneration, coverage, capabilities };
      if (detail === "runtime") return ok(status);
      const jobs = await jobProgress(context.store);
      if (jobs.kind === "error") return err({ code: "INDEX_UNAVAILABLE" });
      // A disabled or lagging Base source cannot suppress the local runtime.
      // Count only checks at this head. Do not report unknown coverage as zero.
      const routes =
        coverage.base.kind === "none"
          ? err({ code: "COVERAGE_GAP" } as const)
          : await transaction(context.store, (db) => routeProgress(context, db));
      const routeReport: NonNullable<IndexedStatus["routes"]> =
        routes.kind === "ok"
          ? { status: "observed", progress: routes.value }
          : {
              status: "unavailable",
              code: routes.error.code === "COVERAGE_GAP" ? "COVERAGE_GAP" : "INDEX_UNAVAILABLE",
            };
      const { oldestPendingBlock, failures } = jobs.value;
      return ok({
        ...status,
        routes: routeReport,
        jobs: { failures, oldestPendingBlock: oldestPendingBlock === null ? none() : some(oldestPendingBlock) },
      });
    },
    catalog: assets("catalog"),
    load: assets("load"),
    trending: assets("trending"),
    async nested(operation, input, signal) {
      const head = await current(signal);
      if (head.kind === "error") return { status: 503, body: { code: head.error.code } };
      return features.nested({ ...head.value.context, catalog }, operation, input);
    },
    async check(request, signal) {
      const head = await current(signal);
      if (head.kind === "error") return head.error.code === "INDEXING" ? indexing : unavailable;
      const status = await routeStatus(head.value.context.store, request);
      if (status.status === "ready" && status.hash !== head.value.context.blockHash) return indexing;
      return status;
    },
  };
  if (expected.profile === "stage") {
    handlers.approval = async (hash, runtime, signal) => {
      const head = await current(signal);
      if (head.kind === "error" || head.value.runtime.generation !== runtime.generation) return err("UNAVAILABLE");
      const { context } = head.value;
      const reply = await launcher.approval(context.fork, hash, context.store.signal);
      if (reply.kind === "error") return reply;
      const latest = await current(signal);
      if (latest.kind === "error" || !isDeepStrictEqual(context.fork, latest.value.context.fork))
        return err("UNVERIFIED");
      return reply;
    };
  }
  if (
    expected.profile !== "demo" &&
    !("routePolicyVersion" in expected.runtime.manifest && expected.runtime.manifest.routePolicyVersion === 2)
  ) {
    handlers.registration = async (runtime, signal) => {
      const head = await current(signal);
      if (head.kind === "error" || head.value.runtime.generation !== runtime.generation) return none();
      const { context } = head.value;
      if (!(await refreshVerifier(context, launcher))) return none();
      return some((request) => registerChecked(context, expected, launcher, request, async () => true));
    };
  }
  return handlers;
}
