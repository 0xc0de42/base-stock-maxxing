import { ok, type Result } from "@fusion/catalog-contracts";
import type { Logger } from "../config/logger.js";
import { startFusion, type RunningFusion } from "../http/fusion.js";
import type { ApplicationSettings } from "./config.js";
import { openPool } from "./database.js";
import type { IndexedFeatures } from "./features.js";
import { forkClient } from "./fork-client.js";
import { indexedHandlers } from "./handlers.js";
import type { ConsumerError, Outcome } from "./model.js";
import { withDeadline } from "./ponder.js";
import { startWorkers } from "./workers.js";

export interface RunningApplication extends Pick<RunningFusion, "publicServer" | "sockets"> {
  stop(): Promise<Outcome<void>>;
}

type StartError = { code: "IDENTITY_UNAVAILABLE" | "API_LISTEN_FAILED" };

/** Bind first so private probes are available even during a long backfill. */
export async function startApplication(
  settings: ApplicationSettings,
  features: IndexedFeatures,
  logger: Logger,
  options: Parameters<typeof startFusion>[3] = {},
): Promise<Result<RunningApplication, StartError>> {
  const { http, consumer, expected } = settings;
  const controller = new AbortController();
  const report = (error: ConsumerError) => logger.warn("fusion.index.pool", { code: error.code });
  const pool = openPool(consumer.databaseUrl, report);
  const catalogPool = openPool(consumer.databaseUrl, report, "catalog");
  const closePools = () => Promise.all([pool.end(), catalogPool.end()]);
  const store = { pool, signal: controller.signal, scopeId: consumer.scopeId, generationId: consumer.generationId };
  const client = forkClient(http.APP_ENV, options.socketRoot);
  const catalog = { ...store, pool: catalogPool };
  const handlers = indexedHandlers(store, catalog, expected, features, client);
  const opened = await startFusion(http, handlers, logger, options);
  if (opened.kind === "error") {
    await closePools();
    return opened;
  }
  const api = opened.value;
  const workers = startWorkers(store, catalog, settings, client, logger);
  let closing: Promise<Outcome<void>> | undefined;
  async function shutdown(): Promise<Outcome<void>> {
    const stopped = api.stop();
    controller.abort();
    try {
      const [result] = await Promise.all([workers(), stopped]);
      return result;
    } finally {
      await closePools();
    }
  }
  return ok({
    publicServer: api.publicServer,
    sockets: api.sockets,
    stop: () => (closing ??= withDeadline(shutdown(), http.CATALOG_SHUTDOWN_TIMEOUT_MS, { code: "SHUTDOWN_TIMEOUT" })),
  });
}
