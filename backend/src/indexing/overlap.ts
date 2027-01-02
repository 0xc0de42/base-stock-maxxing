import type { IndexedContext } from "./features.js";

/** Every field that selects evidence. Two requests share a read only if they verified the same checkpoint. */
function checkpoint({ store, runtime, manifestHash, fork, blockNumber, blockHash, blockTimestamp }: IndexedContext) {
  return JSON.stringify([
    store.scopeId,
    store.generationId,
    runtime.generation,
    manifestHash,
    fork,
    blockNumber,
    blockHash,
    blockTimestamp,
  ]);
}

/**
 * Let overlapping requests at one verified checkpoint join a read that is still
 * running. This is not a cache: a settled read is forgotten, so a later request
 * always reads again. Callers must not modify the shared result.
 */
export function shareOverlapping<T>(read: (ctx: IndexedContext) => Promise<T>): (ctx: IndexedContext) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  return (ctx) => {
    const key = checkpoint(ctx);
    const current = running.get(key);
    if (current) return current;
    const work = read(ctx).finally(() => running.delete(key));
    running.set(key, work);
    return work;
  };
}
