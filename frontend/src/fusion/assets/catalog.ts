import {
  ASSET_DESTINATIONS,
  assetDestinationQuery,
  err,
  type AssetLoadQuery,
  type AssetLoadRequestV2,
  type AssetLoadResponseV2,
  type ExecutionContext,
} from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import { assetQueryKey, type AssetClient, type AssetClientError } from "./client";
import { createAssetHoldings } from "./holdings";
import { createAssetStore, type AssetStore } from "./store";

const MAX_INACTIVE_QUERIES = 12;
const MAX_HYDRATION_ATTEMPTS = 35;
const POLL_MS = 10_000;
const MAX_POLL_MS = 60_000;
type SeedRequest = Extract<AssetLoadRequestV2, { kind: "bootstrap" | "hydrate" }>;
type Entry = { store: AssetStore; readers: number; nextAttempt: number; delay: number };
type Scope = AssetLoadQuery["scope"];

function responseExecution(response: AssetLoadResponseV2): ExecutionContext | undefined {
  if ("execution" in response) return response.execution;
  if ("snapshot" in response) return response.snapshot.execution;
  for (const key of ASSET_DESTINATIONS) {
    const destination = response.destinations[key];
    if (destination.status === "ready") return destination.snapshot.execution;
  }
}

/** A deployment owns one bootstrap, its hydration token, and a bounded cache shared across tabs. */
export function createAssetCatalog(scope: Scope, client: AssetClient, executionChainId = scope.chainId) {
  const entries = new Map<string, Entry>();
  const fixed = new Map(ASSET_DESTINATIONS.map((name) => [assetQueryKey(assetDestinationQuery(scope, name)), name]));
  let executionKey: string | undefined;
  let seed: AbortController | undefined;
  let seeded = false;
  let hydration: ReturnType<typeof setTimeout> | undefined;
  let resumeHydration: (() => void) | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let subscribers = 0;
  let visible = true;
  function available() {
    return (
      (typeof document === "undefined" || !document.hidden) &&
      (typeof navigator === "undefined" || navigator.onLine !== false)
    );
  }

  function stopSeed() {
    seed?.abort();
    seed = undefined;
    clearTimeout(hydration);
    resumeHydration = undefined;
  }
  function restart() {
    stopSeed();
    seeded = false;
    holdings.reset();
    for (const { store } of [...entries.values()]) {
      store.pause();
      store.reset();
    }
    if (subscribers && visible) {
      for (const [key, entry] of entries) if (entry.readers) entry.store.activate(fixed.has(key));
      startSeed();
    }
  }
  // A replacement fork invalidates even inactive queries. Never blend old pages into a new execution.
  const scoped: AssetClient = {
    async read(request, signal) {
      const claimed = "scope" in request ? request.scope : request.query.scope;
      if (scope.deploymentId !== claimed.deploymentId || scope.chainId !== claimed.chainId)
        return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      const result = await client.read(request, signal);
      if (signal.aborted) return err({ code: "CANCELLED" });
      if (result.kind === "error") return result;
      const execution = responseExecution(result.value);
      if (execution) {
        if ((execution.kind === "fork" ? execution.chainId : scope.chainId) !== executionChainId)
          return err({ code: "UNSUPPORTED_DEPLOYMENT" });
        const key = JSON.stringify(execution);
        if (executionKey && key !== executionKey) {
          executionKey = key;
          restart();
          return err({ code: "CANCELLED" });
        }
        executionKey = key;
      }
      return result;
    },
  };

  const holdings = createAssetHoldings(scoped);

  function entryFor(query: AssetLoadQuery): Entry {
    const key = assetQueryKey(query);
    const previous = entries.get(key);
    if (previous?.readers) return previous;
    const entry = previous ?? { store: createAssetStore(query, scoped), readers: 0, nextAttempt: 0, delay: POLL_MS };
    entries.delete(key);
    entries.set(key, entry);
    const inactive = [...entries].filter(([id, cached]) => !cached.readers && !fixed.has(id));
    for (const [id, cached] of inactive.slice(0, Math.max(0, inactive.length - MAX_INACTIVE_QUERIES))) {
      cached.store.pause();
      entries.delete(id);
    }
    return entry;
  }
  function finish(error?: AssetClientError) {
    stopSeed();
    seeded = true;
    if (error) for (const key of fixed.keys()) entries.get(key)?.store.seedFailed(error);
  }
  function hydrate(input: SeedRequest, controller: AbortController, remaining: number) {
    readSeed(input, controller, remaining).catch((error: unknown) => {
      // The client answers an expected failure with a result; a throw here is a defect. Surface it, don't hang.
      logger.error("assets.seed.defect", { kind: input.kind, error });
      if (!controller.signal.aborted) finish({ code: "INVALID_CONTRACT" });
    });
  }
  async function readSeed(input: SeedRequest, controller: AbortController, remaining: number) {
    const result = await scoped.read(input, controller.signal);
    if (controller.signal.aborted) return;
    if (result.kind === "error") return finish(result.error);
    const response = result.value;
    if (!("destinations" in response)) return finish({ code: "INVALID_CONTRACT" });
    for (const name of ASSET_DESTINATIONS) {
      const destination = response.destinations[name];
      const { store } = entryFor(assetDestinationQuery(scope, name));
      if (destination.status === "ready") store.seed(destination.snapshot, response);
      else if (destination.status === "failed") store.seedFailed(destination.error);
    }
    if (response.hydration.kind === "none") return finish();
    const { token, retryAfterMs, expiresAtMs } = response.hydration.value;
    if (!remaining || expiresAtMs <= Date.now() + retryAfterMs) return finish({ code: "STALE_CURSOR" });
    const retry = () => {
      if (!visible) {
        resumeHydration = retry;
        return;
      }
      resumeHydration = undefined;
      if (expiresAtMs <= Date.now()) return finish({ code: "STALE_CURSOR" });
      hydrate({ version: 2, kind: "hydrate", scope, token }, controller, remaining - 1);
    };
    hydration = setTimeout(retry, retryAfterMs);
  }
  function startSeed() {
    if (seed || seeded || !visible || !subscribers) return;
    seed = new AbortController();
    hydrate({ version: 2, kind: "bootstrap", scope }, seed, MAX_HYDRATION_ATTEMPTS);
  }
  function schedule() {
    clearTimeout(poll);
    if (visible && subscribers) poll = setTimeout(tick, POLL_MS);
  }
  function tick(force = false) {
    if (!visible || !subscribers) return;
    const now = Date.now();
    for (const entry of [...entries.values()]) {
      if (!entry.readers || (!force && entry.nextAttempt > now)) continue;
      const current = entry.store.getSnapshot();
      if (current.state.status === "failed" || current.state.status === "retained-error") {
        // A slow external source must never throttle the healthy Fusion registry.
        entry.nextAttempt = now + entry.delay;
        entry.delay = Math.min(MAX_POLL_MS, entry.delay * 2);
        if (current.state.status === "failed") current.refresh();
        else entry.store.check();
      } else {
        entry.delay = POLL_MS;
        entry.nextAttempt = 0;
        entry.store.check();
      }
    }
    schedule();
  }
  function resume() {
    visible = available();
    if (visible) {
      for (const [key, entry] of entries) if (entry.readers) entry.store.activate(!seeded && fixed.has(key));
      startSeed();
      resumeHydration?.();
      tick(true);
    } else {
      stopSeed();
      clearTimeout(poll);
      for (const entry of entries.values()) entry.store.pause();
    }
  }
  function stop() {
    if (subscribers) return;
    stopSeed();
    clearTimeout(poll);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", resume);
    }
  }
  function subscribe(query: AssetLoadQuery, listener: () => void) {
    const entry = entryFor(query);
    const unsubscribe = entry.store.subscribe(listener);
    if (++subscribers === 1) {
      if (typeof document !== "undefined") {
        visible = available();
        document.addEventListener("visibilitychange", resume);
        window.addEventListener("online", resume);
        window.addEventListener("offline", resume);
      }
      startSeed();
      schedule();
    }
    if (++entry.readers === 1 && visible) entry.store.activate(!seeded && fixed.has(assetQueryKey(query)));
    return () => {
      unsubscribe();
      if (--entry.readers === 0) entry.store.pause();
      // A tab switch unmounts the old consumer before mounting the new one.
      if (--subscribers === 0) queueMicrotask(stop);
    };
  }
  return {
    subscribe,
    getSnapshot: (query: AssetLoadQuery) => entryFor(query).store.getSnapshot(),
    launch(share: string, state: "verified" | "reorged") {
      for (const name of ["discover", "fusion", "all"] as const) {
        const entry = entryFor(assetDestinationQuery(scope, name));
        entry.nextAttempt = 0;
        entry.delay = POLL_MS;
        entry.store.launch(share, state);
        if (name === "discover" && !entry.readers && state === "verified") {
          // Let same-turn launches or a returning reader share one page-zero read.
          queueMicrotask(() => {
            if (!entry.readers && available()) entry.store.warmLaunch(share);
          });
        }
      }
    },
    check: tick,
    client: scoped,
    holdings,
  };
}
export type AssetCatalog = ReturnType<typeof createAssetCatalog>;
