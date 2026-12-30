import { err, ok } from "@fusion/catalog-contracts";
import { Client } from "pg";
import { z } from "zod";
import { transaction, type Store } from "../database.js";
import type { ConsumerError, Outcome } from "../model.js";
import { resolveRoutes } from "./jobs.js";

export interface RouteWorker {
  reconcile(): Promise<Outcome<void>>;
  stop(): Promise<void>;
}

// The application starts reconciliation only after verifying the deployment.
// LISTEN is deliberately a separate connection, never a pool checkout. A
// notification carries no authority and simply wakes the durable worker.
export function startRouteWorker(
  store: Store,
  databaseUrl: string,
  onError: (error: ConsumerError) => void,
): RouteWorker {
  const controller = new AbortController();
  const signal = AbortSignal.any([store.signal, controller.signal]);
  const scoped = { ...store, signal };
  let listener: Client | undefined;
  let running: Promise<Outcome<void>> | undefined;
  let closing: Promise<void> | undefined;
  let pending = false;
  let timer: NodeJS.Timeout | undefined;
  let failures = 0;

  function wake() {
    if (signal.aborted) return;
    reconcile().catch((cause: unknown) => {
      queueMicrotask(() => {
        throw cause instanceof Error ? cause : new Error("Route worker defect");
      });
    });
  }

  async function subscribe(): Promise<Outcome<void>> {
    const client = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
    });
    function disconnected() {
      if (listener !== client || signal.aborted) return;
      listener = undefined;
      onError({ code: "DATABASE_IO", reason: "ROUTE_LISTENER_CLOSED" });
      wake();
    }
    client.once("end", disconnected);
    client.on("error", disconnected);
    client.on("notification", wake);
    listener = client;
    try {
      await client.connect();
      await client.query("LISTEN route_result");
      return ok(undefined);
    } catch (cause) {
      if (listener === client) listener = undefined;
      await client.end();
      if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
      return err({ code: "DATABASE_IO", reason: "ROUTE_LISTENER_FAILED" });
    }
  }

  async function drain(): Promise<Outcome<void>> {
    while (pending && !signal.aborted) {
      pending = false;
      if (!listener) {
        const connected = await subscribe();
        if (connected.kind === "error") return connected;
      }
      const result = await resolveRoutes(scoped);
      if (result.kind === "error") return result;
      if (result.value === 32) pending = true;
    }
    if (signal.aborted) return err({ code: "STOPPED" });
    // Bound the wait for lost input notifications and abandoned leases.
    // No launch history scan is scheduled when there is no unfinished work.
    const waiting = await transaction(scoped, async (db) => {
      const result = await db.query(
        `SELECT EXISTS(SELECT 1 FROM fusion_app.route_job WHERE scope_id=$1 AND generation_id=$2
          AND state IN ('waiting','running')) AS waiting`,
        [store.scopeId, store.generationId],
      );
      const row = z.object({ waiting: z.boolean() }).safeParse(result.rows[0]);
      return row.success ? ok(row.data.waiting) : err({ code: "INVALID_JOB" as const });
    });
    if (waiting.kind === "error") return waiting;
    if (waiting.value && !signal.aborted) timer = setTimeout(wake, 5000);
    return ok(undefined);
  }

  function reconcile(): Promise<Outcome<void>> {
    if (signal.aborted) return Promise.resolve(err({ code: "STOPPED" }));
    pending = true;
    if (running) return running;
    clearTimeout(timer);
    running = drain().then((result) => {
      running = undefined;
      if (!signal.aborted) {
        if (result.kind === "error") {
          onError(result.error);
          timer = setTimeout(wake, Math.min(30_000, 500 * 2 ** Math.min(6, failures++)));
        } else {
          failures = 0;
          if (pending) wake();
        }
      }
      return result;
    });
    return running;
  }

  async function close() {
    signal.removeEventListener("abort", aborted);
    controller.abort();
    clearTimeout(timer);
    await running;
    await listener?.end();
    listener = undefined;
  }
  function stop() {
    return (closing ??= close());
  }
  function aborted() {
    stop().catch((cause: unknown) => {
      queueMicrotask(() => {
        throw cause instanceof Error ? cause : new Error("Route shutdown defect");
      });
    });
  }
  signal.addEventListener("abort", aborted, { once: true });
  return { reconcile, stop };
}
