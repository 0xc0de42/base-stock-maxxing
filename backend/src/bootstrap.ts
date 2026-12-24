import type { Server } from "node:http";
import { none, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { ConfigError } from "./config/env";
import { createLogger, processWriter, type Logger, type LogLevel } from "./config/logger";

/** What a process runs once its settings and checks have passed. */
export interface Service {
  servers: readonly Server[];
  /** Opens the servers' ports. */
  listen(): void;
  /** Releases what the servers used. Called after their last response. */
  stop(): Promise<void>;
  /** Limits a shutdown: the open requests and `stop` together. */
  shutdownTimeoutMs: number;
}

/** Stops accepting connections and waits for the open requests. */
function drain(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function stopService(service: Service): Promise<void> {
  await Promise.all(service.servers.map(drain));
  await service.stop();
}

/**
 * Runs one backend process from its loaded settings to its exit. A signal, a port that can't be opened and a
 * defect all end in the same shutdown, which runs once. It exits 0 only when a signal asked for it and nothing
 * failed. `name` starts the process's lifecycle events, such as `catalog.start.failed`.
 */
export function bootstrap<Config extends { LOG_LEVEL?: LogLevel }>(
  name: "catalog" | "gateway",
  loaded: Result<Config, ConfigError>,
  start: (config: Config, logger: Logger) => Promise<Result<Service, string>>,
): void {
  const write = processWriter();
  if (loaded.kind === "error") {
    const { code, field } = loaded.error;
    createLogger({ write }).error("config.invalid", { code, field });
    process.exitCode = 1;
    return;
  }
  const logger = createLogger({ level: loaded.value.LOG_LEVEL, write });
  let running: Option<Service> = none();
  let stopping = false;

  /** `process.exit()` without a code uses `process.exitCode`, so a failure during the shutdown still counts. */
  function shutdown(): void {
    if (stopping) return;
    stopping = true;
    if (running.kind === "none") process.exit();
    setTimeout(() => process.exit(), running.value.shutdownTimeoutMs);
    stopService(running.value).then(
      () => process.exit(),
      (error: unknown) => {
        logger.error(`${name}.shutdown.failed`, { error });
        process.exit(1);
      },
    );
  }
  function fail(event: string, fields: Parameters<Logger["error"]>[1]): void {
    logger.error(event, fields);
    process.exitCode = 1;
    shutdown();
  }

  process.on("unhandledRejection", (error) => fail("process.fatal", { source: "unhandledRejection", error }));
  process.on("uncaughtException", (error) => fail("process.fatal", { source: "uncaughtException", error }));
  // Once each: a second signal ends a slow shutdown at once.
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  start(loaded.value, logger).then(
    (started) => {
      if (started.kind === "error") return fail(`${name}.start.failed`, { code: started.error });
      const service = started.value;
      running = some(service);
      for (const server of service.servers) {
        server.on("error", (error) => fail(`${name}.listen.failed`, { error }));
      }
      service.listen();
    },
    // The name only: a client's message can hold the RPC URL.
    (error: unknown) => fail(`${name}.start.failed`, { name: error instanceof Error ? error.name : "unknown" }),
  );
}
