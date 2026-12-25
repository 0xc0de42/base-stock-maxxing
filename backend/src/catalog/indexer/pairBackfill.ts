import type { StageMaintenance } from "../maintenance";
import type { ClankerIndex, IndexError } from "./contract";
import type { BaseRpc } from "./rpc";

const batchSize = 3;
const idleDelay = 60_000;
const retryDelay = 15_000;
const deferral = 600_000;

/** Reads the pair type of launches recorded without one: rows older than the column, and reads
 * that failed while indexing. Progress is the empty column itself, so a restart resumes. */
export function startPairBackfill(
  index: ClankerIndex,
  rpc: BaseRpc,
  onError: (error: IndexError) => void,
  maintenance?: StageMaintenance,
): { stop(): Promise<void> } {
  const spacing = maintenance ? 3_000 : 1_000;
  const deferred = new Map<string, number>();
  let size = batchSize;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active = Promise.resolve();

  /** Reads one batch and returns the delay before the next. */
  async function step(): Promise<number> {
    const now = Date.now();
    for (const [token, until] of deferred) if (until <= now) deferred.delete(token);
    const found = index.unpaired(size, [...deferred.keys()]);
    if (found.kind === "error") {
      onError(found.error);
      return retryDelay;
    }
    const launches = found.value;
    if (!launches.length) return idleDelay;
    const chain = await rpc.checkChain();
    if (chain.kind === "error") {
      onError(chain.error);
      return retryDelay;
    }
    const pairs = await rpc.pairTypes(launches);
    if (stopped) return idleDelay;
    if (pairs.kind === "error") {
      onError(pairs.error);
      if (pairs.error.code === "THROTTLED") return retryDelay;
      // One unreadable launch fails its whole batch. Read them singly to find and defer it.
      if (launches.length === 1) deferred.set(launches[0].token, now + deferral);
      size = 1;
      return spacing;
    }
    size = batchSize;
    for (const [i, launch] of launches.entries()) {
      const pair = pairs.value[i];
      if (pair.kind === "none") {
        onError({ code: "INVALID_RESPONSE" });
        deferred.set(launch.token, now + deferral);
        continue;
      }
      const saved = index.savePair(launch, pair.value);
      if (saved.kind === "error") {
        onError(saved.error);
        return retryDelay;
      }
    }
    return spacing;
  }
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref();
  }
  async function turn(): Promise<void> {
    if (!maintenance) {
      schedule(await step());
      return;
    }
    const ran = await maintenance.tryRun(async () => {
      schedule(await step());
    });
    if (!ran) schedule(spacing);
  }
  function run() {
    active = turn().catch((cause: unknown) => {
      onError({ code: "UNEXPECTED", cause });
      schedule(30_000);
    });
  }
  schedule(spacing);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
