import { isDeepStrictEqual } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import { commitPage, reconcileCursor } from "./cursor.js";
import { openPool, type Store } from "./database.js";
import type { ConsumerError, Head, Outcome, PhaseListener } from "./model.js";
import { readPage } from "./page.js";
import { PonderReader, withDeadline } from "./ponder.js";
import type { ConsumerSettings } from "./settings.js";
import { recoverJobs } from "./worker.js";

export type { ConsumerError } from "./model.js";
export interface ConsumerOptions {
  pageSize?: number;
  maxGroupSize?: number;
  renewalMs?: number;
  leaseMs?: number;
  shutdownMs?: number;
  readTimeoutMs?: number;
  onError?: (error: ConsumerError) => void;
  onPhase?: PhaseListener;
  /** Raised after catching the current head, including a quiet restart. */
  onSynchronized?: () => void;
}

export interface Consumer {
  reconcile(): Promise<Outcome<void>>;
  stop(): Promise<Outcome<void>>;
}

function backoff(attempt: number): number {
  return Math.round(Math.min(30_000, 250 * 2 ** Math.min(attempt, 7)) * (0.5 + Math.random() / 2));
}

function validLimits(options: ConsumerOptions): boolean {
  const within = (value: number | undefined, max: number) =>
    value === undefined || (Number.isSafeInteger(value) && value > 0 && value <= max);
  return (
    within(options.pageSize, 1_024) &&
    within(options.maxGroupSize, 1_024) &&
    [options.renewalMs, options.leaseMs, options.shutdownMs, options.readTimeoutMs].every((ms) =>
      within(ms, 2_147_483_647),
    )
  );
}

async function catchUp(store: Store, reader: PonderReader, options: ConsumerOptions): Promise<Outcome<Head>> {
  const selected = await reader.head();
  if (selected.kind === "error") return selected;
  const head = selected.value;
  const current = await reconcileCursor(store, head, () => reader.readyHead());
  if (current.kind === "error") return current;
  let cursor = current.value;
  while (cursor.through.kind === "none" || cursor.through.value.block < head.throughBlock) {
    const page = await readPage(reader, head, cursor, options.pageSize ?? 64, options.maxGroupSize ?? 256);
    if (page.kind === "error") return page;
    const commit = await commitPage(store, cursor, page.value, options.onPhase);
    if (commit.kind === "error") return commit;
    cursor = commit.value;
  }
  return ok(head);
}

// One local stream and one generation per instance. An incompatible build
// starts with its own settings, subscription and database key.
export function startConsumer(settings: ConsumerSettings, options: ConsumerOptions = {}): Consumer {
  const report = options.onError ?? ((error) => console.error("Fusion consumer", error));
  if (!validLimits(options)) {
    const error: ConsumerError = { code: "INVALID_OPTIONS" };
    report(error);
    return { reconcile: async () => err(error), stop: async () => ok(undefined) };
  }
  const controller = new AbortController();
  const { signal } = controller;
  const reader = new PonderReader(settings, options.readTimeoutMs ?? 5_000, signal);
  const pool = openPool(settings.databaseUrl, report);
  const store = { pool, signal, scopeId: settings.scopeId, generationId: settings.generationId };
  let running: Promise<Outcome<void>> | undefined;
  let closing: Promise<Outcome<void>> | undefined;
  let pending = false;
  let streamVersion = 0;
  let unsubscribe: (() => void) | undefined;
  let subscriptionTimer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let disconnects = 0;
  let failures = 0;

  // Cursor commits make work durable. Enrichment can use the second pool
  // connection, but must never hold up a newer head or its readiness proof.
  let jobs: Promise<void> | undefined;
  let jobsPending = false;
  let jobTimer: NodeJS.Timeout | undefined;
  let jobFailures = 0;

  function wakeJobs(): void {
    if (signal.aborted) return;
    if (jobs) {
      jobsPending = true;
      return;
    }
    if (jobFailures && jobTimer) return;
    clearTimeout(jobTimer);
    jobsPending = false;
    jobs = recoverJobs(store, options.leaseMs ?? 15_000, options.onPhase).then((result) => {
      jobs = undefined;
      if (signal.aborted) return;
      if (result.kind === "error") {
        report(result.error);
        jobTimer = setTimeout(() => {
          jobTimer = undefined;
          wakeJobs();
        }, backoff(jobFailures++));
        return;
      }
      jobFailures = 0;
      if (jobsPending) wakeJobs();
      else if (result.value.kind === "some") jobTimer = setTimeout(wakeJobs, result.value.value);
    });
    jobs.catch((cause: unknown) => {
      queueMicrotask(() => {
        throw cause instanceof Error ? cause : new Error("Metadata worker defect");
      });
    });
  }

  async function pass(): Promise<Outcome<void>> {
    const result = await catchUp(store, reader, options);
    if (result.kind === "error") return result;
    wakeJobs();

    // A head change during catch-up must not need another live callback.
    const latest = await reader.head();
    if (latest.kind === "error") return latest;
    if (!isDeepStrictEqual(result.value, latest.value)) pending = true;
    return ok(undefined);
  }

  async function drain(): Promise<Outcome<void>> {
    let conflicts = 0;
    while (pending && !signal.aborted) {
      pending = false;
      const result = await pass();
      if (result.kind === "error") {
        if (result.error.code !== "STALE_BATCH" || ++conflicts > 8) return result;
        pending = true;
      }
    }
    return signal.aborted ? err({ code: "STOPPED" }) : ok(undefined);
  }

  function reconcile(): Promise<Outcome<void>> {
    if (signal.aborted) return Promise.resolve(err({ code: "STOPPED" }));
    pending = true;
    if (running) return running;
    clearTimeout(retryTimer);
    running = drain().then((result) => {
      running = undefined;
      if (!signal.aborted) {
        if (result.kind === "error") {
          report(result.error);
          retryTimer = setTimeout(wake, backoff(failures++));
        } else {
          failures = 0;
          options.onSynchronized?.();
          if (pending) wake();
        }
      }
      return result;
    });
    return running;
  }

  function wake(): void {
    if (signal.aborted) return;
    if (running) {
      pending = true;
      return;
    }
    reconcile().catch((cause: unknown) => {
      // Surface unexpected defects at the process boundary.
      queueMicrotask(() => {
        throw cause instanceof Error ? cause : new Error("Consumer defect");
      });
    });
  }

  function disconnect(): void {
    ++streamVersion;
    clearTimeout(subscriptionTimer);
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function subscribe(): void {
    if (signal.aborted) return;
    disconnect();
    const version = streamVersion;
    unsubscribe = reader.subscribe(
      () => {
        if (version !== streamVersion) return;
        disconnects = 0;
        wake();
      },
      (error) => {
        if (version !== streamVersion) return;
        disconnect();
        report(error);
        subscriptionTimer = setTimeout(subscribe, backoff(disconnects++));
      },
    );
    subscriptionTimer = setTimeout(subscribe, options.renewalMs ?? 60_000);
    // The live protocol has no open acknowledgement. Subscribe first and
    // immediately catch up, both at boot and on each bounded renewal.
    wake();
  }

  async function close(): Promise<Outcome<void>> {
    controller.abort();
    disconnect();
    clearTimeout(retryTimer);
    clearTimeout(jobTimer);
    await Promise.all([running, jobs]);
    await Promise.all([pool.end(), reader.drain()]);
    return ok(undefined);
  }

  subscribe();
  return {
    reconcile,
    stop: () => (closing ??= withDeadline(close(), options.shutdownMs ?? 5_000, { code: "SHUTDOWN_TIMEOUT" })),
  };
}
