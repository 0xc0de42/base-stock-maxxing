import { addressSchema, err, hashSchema, ok } from "@fusion/catalog-contracts";
import { z } from "zod";
import approved from "./approvedLaunches.json";
import type { ApprovedLaunch, ClankerIndex, IndexError, IndexResult } from "./indexer/contract";
import type { BaseRpc } from "./indexer/rpc";
import { ingestClankerReceipts } from "./indexer/worker";
import type { StageMaintenance } from "./maintenance";

/** The only list of launches shown regardless of the index start block. Symbols are for people
 * reading the file: names and tickers come from the launch receipt. */
const schema = z
  .array(
    z.object({
      symbol: z.string().min(1),
      token: addressSchema.toLowerCase(),
      transactionHash: hashSchema.toLowerCase(),
      blockNumber: z.number().int().positive(),
    }),
  )
  .refine(
    (entries) => new Set(entries.map((entry) => entry.token)).size === entries.length,
    "Duplicate approved token",
  );

/** Launches after the pin don't exist on the fork. */
export function approvedLaunches(pinBlock: number): readonly ApprovedLaunch[] {
  return schema.parse(approved).filter((entry) => entry.blockNumber <= pinBlock);
}

interface ApprovedIngestion {
  rpc: BaseRpc;
  approved: readonly ApprovedLaunch[];
  onError: (error: IndexError) => void;
  maintenance?: StageMaintenance;
}

/** Records each approved launch from its own receipt, one receipt per step, then stops.
 * Recorded launches stay in the index file, so a restart only reads what is missing. */
export function startApprovedIngestion(
  index: ClankerIndex,
  { rpc, approved, onError, maintenance }: ApprovedIngestion,
): { stop(): Promise<void> } {
  const spacing = maintenance ? 3_000 : 1_000;
  let queue = [...approved];
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active = Promise.resolve();

  function recorded(): IndexResult<Set<string>> {
    const status = index.reader.status();
    if (status.kind === "error") return status;
    const found = index.reader.lookup(
      status.value.revision,
      queue.map((entry) => entry.token),
    );
    return found.kind === "error" ? found : ok(new Set(found.value.map((launch) => launch.token)));
  }
  async function step(): Promise<void> {
    const known = recorded();
    if (known.kind === "error") {
      onError(known.error);
      schedule(30_000);
      return;
    }
    queue = queue.filter((entry) => !known.value.has(entry.token));
    const next = queue[0];
    if (!next) return;
    const saved = await ingestClankerReceipts(index, rpc, [next.transactionHash]);
    const result: IndexResult<void> =
      saved.kind === "error"
        ? saved
        : saved.value.some((launch) => launch.token === next.token)
          ? ok(undefined)
          : err({ code: "NO_LAUNCH" });
    queue.shift();
    if (result.kind === "error") onError(result.error);
    // A receipt that proves no such launch is a wrong approval. Other failures are retried last.
    const failed = result.kind === "error" && result.error.code !== "NO_LAUNCH";
    if (failed) queue.push(next);
    schedule(failed ? 5_000 : spacing);
  }
  function schedule(delay: number) {
    if (stopped || !queue.length) return;
    timer = setTimeout(run, delay);
    timer.unref();
  }
  function run() {
    active = (
      maintenance
        ? maintenance.tryRun(step).then((ran) => {
            if (!ran) schedule(3_000);
          })
        : step()
    ).catch((cause: unknown) => {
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
