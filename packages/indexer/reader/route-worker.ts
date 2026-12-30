import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Pool } from "pg";
import type { Hex } from "viem";
import { activeExecutor } from "../src/sources.js";
import type { ReaderConfig } from "./manifest.js";
import { checkSavedRoute } from "./route-check.js";
import { collectRouteInput } from "./route-input.js";
import { bound, ready } from "./route-policy.js";
import { routeRpc, type RouteMetrics } from "./route-rpc.js";
import {
  claimRouteCheck,
  claimRouteInput,
  completeRouteCheck,
  completeRouteInput,
  type RouteStore,
  type StoreError,
} from "./route-store.js";
import type { Fetcher, VerifiedHead, VerificationError } from "./verification.js";

export type RouteSlice = RouteMetrics & { more: boolean };
export type RouteProgress = Result<RouteSlice, StoreError | VerificationError>;

async function available(pool: Pool): Promise<Result<boolean, StoreError>> {
  try {
    const reply = await pool.query("SELECT to_regclass('chain_ops.saved_route') IS NOT NULL AS ready");
    return ok(reply.rows[0]?.ready === true);
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "READER_DATABASE_IO" });
  }
}

// Claims are bound to the current published head. A later head, invalidated
// anchor, replaced registration or newer attempt fences completion in SQL.
export function routeWorker(config: ReaderConfig, pool: Pool, fetcher: Fetcher) {
  const enabled = config.manifest.profile !== "fixture" && !!activeExecutor(config.manifest.sources);
  // Reuse successful discovery subcalls across retries at this exact hash.
  // Validation is scoped to one slice so an explicit review always requotes.
  let inputsAt: { hash: Hex; cache: Map<string, Hex> } | undefined;
  async function drain(
    head: VerifiedHead,
    signal: AbortSignal,
    recheck: () => Promise<Result<void, VerificationError | StoreError>>,
  ): Promise<RouteProgress> {
    const metrics: RouteSlice = { structural: 0, validation: 0, quotes: 0, simulations: 0, writes: 0, more: false };
    if (!enabled || signal.aborted) return ok(metrics);
    const view = await available(pool);
    if (view.kind === "error") return view;
    if (!view.value) return ok(metrics);
    const store: RouteStore = { scopeId: config.scopeId, generationId: config.generationId, pool, signal };
    if (inputsAt?.hash !== head.hash) inputsAt = { hash: head.hash, cache: new Map() };
    const rpc = routeRpc(config, head, fetcher, metrics, inputsAt.cache);
    const deadline = Date.now() + 1500;
    // The database orders explicit requests before expiring passes. Reserve
    // work for new launches too, then yield to head and valuation refreshes.
    for (let round = 0; round < 8 && !signal.aborted && Date.now() < deadline; round++) {
      const checks = await claimRouteCheck(store);
      if (checks.kind === "error") return checks;
      if (checks.value.kind === "some") {
        const task = checks.value.value;
        if (!bound(config, head, task)) return err({ code: "STALE_PROOF" });
        const result = await checkSavedRoute(config, head, rpc, task);
        const verified = await recheck();
        if (verified.kind === "error") return verified;
        const saved = await completeRouteCheck(
          store,
          task,
          result.kind === "simulated" && !ready(task, Date.now())
            ? { kind: "failed", reason: "REGISTRATION_DISABLED" }
            : result,
        );
        if (saved.kind === "error") return saved;
        metrics.writes++;
      }
      if (signal.aborted || Date.now() >= deadline) break;
      const inputs = await claimRouteInput(store);
      if (inputs.kind === "error") return inputs;
      if (inputs.value.kind === "some") {
        const task = inputs.value.value;
        if (!bound(config, head, task)) return err({ code: "STALE_PROOF" });
        const result = await collectRouteInput(rpc, task);
        const verified = await recheck();
        if (verified.kind === "error") return verified;
        const saved = await completeRouteInput(store, task, result);
        if (saved.kind === "error") return saved;
        metrics.writes++;
      } else if (checks.value.kind === "none") return ok(metrics);
    }
    return ok({ ...metrics, more: !signal.aborted });
  }
  return {
    drain,
    clear: () => {
      inputsAt = undefined;
    },
  };
}
