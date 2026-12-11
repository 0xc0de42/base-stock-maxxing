import { isHexString, type AbstractProvider, type Log } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { FusionReadError } from "./fusion";

const RANGE = 2_000;
const RANGE_LIMIT = 64;
const LOG_LIMIT = 20_000;
const CHECKPOINT_LIMIT = 64;
type Header = { number: number; hash: string };
export interface Registration<T> { id: string; blockNumber: number; value: T }
type Scan<T> = Result<{ entries: Registration<T>[]; enumeration: "partial" | "complete" }, FusionReadError>;

/** One scanner per factory and execution instance. Never advance over a failed window.
 * A deep reorg can evict the retained ancestry, in which case replay starts at deployment. */
export function createRegistry<T>(
  provider: Pick<AbstractProvider, "getLogs" | "getBlock">,
  factory: string, deploymentBlock: number, topic: string, decode: (log: Log) => T,
) {
  const registrations = new Map<string, Registration<T>>();
  const checkpoints: Header[] = [];
  const canonical = async (header: Header) => (await provider.getBlock(header.number))?.hash === header.hash;
  const scan = async (head: Header, signal?: AbortSignal): Promise<Scan<T>> => {
    try {
      if (head.number < deploymentBlock || !isHexString(head.hash, 32)) return err({ code: "RPC_INVALID_DATA" });
      let previous = checkpoints.at(-1);
      while (previous && (previous.number > head.number || !await canonical(previous))) {
        if (signal?.aborted) return err({ code: "RPC_UNAVAILABLE" });
        checkpoints.pop();
        previous = checkpoints.at(-1);
      }
      const through = previous?.number ?? deploymentBlock - 1;
      for (const [id, entry] of registrations) if (entry.blockNumber > through) registrations.delete(id);
      let start = through + 1;
      for (let i = 0; start <= head.number && i < RANGE_LIMIT && !signal?.aborted; i++) {
        const end = Math.min(start + RANGE - 1, head.number);
        const before = end === head.number ? head : await provider.getBlock(end);
        if (!before?.hash || before.number !== end) return err({ code: "RPC_UNAVAILABLE" });
        const logs = await provider.getLogs({ address: factory, topics: [topic], fromBlock: start, toBlock: end });
        if (logs.length > 10_000) return err({ code: "REGISTRY_LIMIT" });
        const staged = new Map<string, Registration<T>>();
        const observed = new Map<number, string>();
        for (const log of logs) {
          if (log.removed || log.blockNumber < start || log.blockNumber > end ||
            !Number.isSafeInteger(log.blockNumber) || !Number.isSafeInteger(log.index) || log.index < 0 ||
            log.address.toLowerCase() !== factory.toLowerCase() || log.topics[0] !== topic ||
            !isHexString(log.blockHash, 32) || !isHexString(log.transactionHash, 32)) return err({ code: "RPC_INVALID_DATA" });
          const expected = log.blockNumber === end ? before.hash : observed.get(log.blockNumber);
          if (expected && log.blockHash !== expected) return err({ code: "BLOCK_REPLACED" });
          if (log.blockNumber !== end) observed.set(log.blockNumber, log.blockHash);
          const id = [factory, log.blockHash, log.transactionHash, log.index].join(":").toLowerCase();
          if (!staged.has(id)) {
            try { staged.set(id, { id, blockNumber: log.blockNumber, value: decode(log) }); }
            catch { return err({ code: "RPC_INVALID_DATA" }); }
          }
        }
        if (registrations.size + staged.size > LOG_LIMIT) return err({ code: "REGISTRY_LIMIT" });
        // A provider can return stale interior logs even when the requested end is current.
        const blocks = Array.from(observed, ([number, hash]) => ({ number, hash }));
        for (let i = 0; i < blocks.length; i += 16) {
          if (signal?.aborted) return err({ code: "RPC_UNAVAILABLE" });
          if (!(await Promise.all(blocks.slice(i, i + 16).map(canonical))).every(Boolean)) return err({ code: "BLOCK_REPLACED" });
        }
        if (!await canonical({ number: end, hash: before.hash }) || (previous && !await canonical(previous))) {
          return err({ code: "BLOCK_REPLACED" });
        }
        if (signal?.aborted) break;
        for (const [id, entry] of staged) registrations.set(id, entry);
        previous = { number: end, hash: before.hash };
        checkpoints.push(previous);
        if (checkpoints.length > CHECKPOINT_LIMIT) checkpoints.shift();
        start = end + 1;
      }
      if (!await canonical(head)) return err({ code: "BLOCK_REPLACED" });
      return ok({ entries: [...registrations.values()].reverse(), enumeration: start > head.number ? "complete" : "partial" });
    } catch { return err({ code: "RPC_UNAVAILABLE" }); }
  };
  // Valuation and registration readers share checkpoints but never mutate them concurrently.
  let tail: Promise<unknown> = Promise.resolve();
  return (head: Header, signal?: AbortSignal): Promise<Scan<T>> => {
    const task = tail.then(() => scan(head, signal));
    tail = task.then(() => undefined, () => undefined);
    return task;
  };
}
