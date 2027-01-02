import { registerNext } from "./routes/registration.js";
import type { Logger } from "../config/logger.js";
import type { ApplicationSettings } from "./config.js";
import { refreshCatalogSummary } from "./catalogSummary.js";
import { startConsumer } from "./consumer.js";
import type { Store } from "./database.js";
import type { ForkClient } from "./fork-client.js";
import { refreshVerifier } from "./handlers.js";
import { verifiedHead } from "./health.js";
import type { ConsumerError, Outcome } from "./model.js";
import { purgeReviews } from "./review.js";
import { startRouteWorker } from "./routes/worker.js";
import { valueSample } from "./valuation.js";

export function startWorkers(
  store: Store,
  catalog: Store,
  settings: ApplicationSettings,
  launcher: ForkClient,
  logger: Logger,
): () => Promise<Outcome<void>> {
  const report = (error: ConsumerError) => {
    if (!store.signal.aborted) logger.warn("fusion.index.worker", { code: error.code });
  };
  const routes = startRouteWorker(store, settings.consumer.databaseUrl, report);
  async function renew() {
    const head = await verifiedHead(store, settings.expected);
    if (head.kind === "ok" && (await refreshVerifier(head.value.context, launcher)) && !registration) {
      registration = registerNext(head.value.context, settings.expected, launcher)
        .then((result) => {
          if (result.kind === "error") report(result.error);
        })
        .finally(() => {
          registration = undefined;
        });
      registration.catch((cause: unknown) => {
        queueMicrotask(() => {
          throw cause;
        });
      });
    }
  }
  let registration: Promise<void> | undefined;
  let renewal: Promise<void> | undefined;
  function tick() {
    if (!renewal && !store.signal.aborted)
      renewal = renew().finally(() => {
        renewal = undefined;
      });
  }
  const lease = setInterval(tick, 10000);
  tick();
  let previous: string | undefined;
  let active: Promise<void> | undefined;
  let pending = false;
  let timer: NodeJS.Timeout | undefined;

  async function synchronize() {
    const purged = await purgeReviews(store);
    if (purged.kind === "error") report(purged.error);
    const head = await verifiedHead(store, settings.expected);
    if (head.kind === "error") {
      previous = undefined;
      return;
    }
    const { context, coverage } = head.value;
    const checkpoint = JSON.stringify([context.blockHash, coverage.base]);
    if (checkpoint !== previous) {
      const result = await routes.reconcile();
      if (result.kind === "ok") previous = checkpoint;
    }
    const sampled = await valueSample(context);
    if (sampled.kind === "error") report(sampled.error);
    else if (sampled.value) pending = true;
    else {
      // Drain observations before spending a catalog connection on projections.
      const refreshed = await refreshCatalogSummary(catalog, {
        number: context.blockNumber,
        hash: context.blockHash,
        timestamp: context.blockTimestamp,
      });
      if (refreshed.kind === "error") report(refreshed.error);
      else if (refreshed.value > 0) pending = true;
    }
  }

  // Renewal observes a short-lived launcher lease independently of wallet
  // ingress. An unchanged checkpoint never schedules another discovery scan.
  async function drain() {
    do {
      pending = false;
      await synchronize();
    } while (pending && !store.signal.aborted);
    active = undefined;
    if (!store.signal.aborted) timer = setTimeout(wake, 15_000);
  }

  function wake() {
    if (store.signal.aborted) return;
    clearTimeout(timer);
    if (active) {
      pending = true;
      return;
    }
    active = drain();
    active.catch((cause: unknown) => {
      queueMicrotask(() => {
        throw cause instanceof Error ? cause : new Error("Verifier worker defect");
      });
    });
  }

  const consumer = startConsumer(settings.consumer, {
    shutdownMs: settings.http.CATALOG_SHUTDOWN_TIMEOUT_MS,
    onError: report,
    onSynchronized: wake,
  });
  return async () => {
    clearInterval(lease);
    await renewal;
    await registration;
    clearTimeout(timer);
    const [closed] = await Promise.all([consumer.stop(), routes.stop(), active]);
    return closed;
  };
}
