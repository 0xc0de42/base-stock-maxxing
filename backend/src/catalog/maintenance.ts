import type { ServerResponse } from "node:http";

/** Stage shares one serialized Anvil endpoint with wallet and catalog reads.
 * Never queue missed ticks. Each worker retries on its own schedule. */
export function stageMaintenance() {
  let readers = 0;
  let running = false;
  return {
    track(response: ServerResponse): void {
      readers++;
      response.once("close", () => {
        readers--;
      });
    },
    async tryRun(task: () => Promise<void>): Promise<boolean> {
      if (readers || running) return false;
      running = true;
      try {
        await task();
        return true;
      } finally {
        running = false;
      }
    },
  };
}

export type StageMaintenance = ReturnType<typeof stageMaintenance>;
