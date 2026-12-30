import type { Pool } from "pg";
import type { ReaderConfig } from "../manifest.js";
import { routeWake } from "../route-wake.js";
import { verification } from "../verification.js";
import { admit } from "./admission.js";
import { failure } from "./rpc.js";
import { createSimulator } from "./simulation.js";
import { reviewStore, type Review } from "./store.js";

type Running = { cancel: AbortController; done: Promise<void> };

// Keep interactive requests independent of scans and of the head renewal
// loop. When the request disappears, the next wake cancels its reads. The
// database independently fences completion even across a lost notification.
export async function runReviews(config: ReaderConfig, pool: Pool, signal: AbortSignal): Promise<void> {
  const { manifest } = config;
  const [active] = manifest.sources;
  if (
    manifest.profile === "fixture" ||
    active.issuanceModel !== "clanker-vault" ||
    active.routePolicyVersion === undefined
  )
    return;
  const simulate = createSimulator({
    ...active.contracts,
    rpcUrl: config.rpcUrl,
    executionVersion: active.executionVersion,
    baseHash: manifest.pin.blockHash,
    baseBlock: manifest.pin.blockNumber,
  });
  const store = reviewStore(config, pool);
  const check = verification(config);
  let defect: Error | undefined;
  const running = new Map<string, Running>();
  const listener = routeWake(config.databaseUrl, signal, () => console.error("REVIEW_LISTEN_IO"), "review_work");

  async function execute(task: Review, cancel: AbortSignal) {
    const head = { number: task.block_number, hash: task.block_hash, timestamp: task.block_timestamp };
    const before = await check.recheck(head, true);
    if (cancel.aborted) return;
    let answer;
    if (before.kind === "error") answer = failure("STALE_HASH");
    else if (task.payload.kind === "basket" && BigInt(task.payload.action.deadline) < task.block_timestamp)
      answer = failure("INVALID_ACTION");
    else {
      const { payload } = task;
      answer =
        payload.kind === "basket"
          ? await simulate(payload.action, cancel)
          : await admit(config, store, task, payload, AbortSignal.any([cancel, AbortSignal.timeout(24_000)]));
      if (cancel.aborted) return;
      const after = await check.recheck(head, true);
      if (after.kind === "error") answer = failure("STALE_HASH");
    }
    if (cancel.aborted) return;
    const saved = await store.complete(task, answer);
    if (saved.kind === "error") console.error(saved.error.code);
  }

  try {
    while (!signal.aborted && !defect) {
      await listener.subscribe();
      const pending = await store.pending();
      if (pending.kind === "error") console.error(pending.error.code);
      const tasks = pending.kind === "ok" ? pending.value : [];
      for (const [id, entry] of running) {
        if (!tasks.some((task) => task.request_id === id)) entry.cancel.abort();
      }
      for (const task of tasks) {
        if (signal.aborted || running.size >= 2) break;
        const id = task.request_id;
        const ms = task.deadline.valueOf() - Date.now();
        if (running.has(id) || ms <= 0) continue;
        const cancel = new AbortController();
        const combined = AbortSignal.any([cancel.signal, signal, AbortSignal.timeout(ms)]);
        const done = execute(task, combined)
          .catch((cause: unknown) => {
            defect = cause instanceof Error ? cause : new Error("Unexpected review failure");
          })
          .finally(() => {
            running.delete(id);
            listener.wake();
          });
        running.set(id, { cancel, done });
      }
      await listener.wait(running.size ? 500 : 2_000);
    }
  } finally {
    for (const entry of running.values()) entry.cancel.abort();
    await Promise.all([listener.close(), ...Array.from(running.values(), (entry) => entry.done)]);
  }
  if (defect) throw defect;
}
