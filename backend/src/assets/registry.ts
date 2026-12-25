import { isDeepStrictEqual } from "node:util";
import { isHexString, type AbstractProvider } from "ethers";
import { z } from "zod";
import { addressSchema, err, hashSchema, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { Logger } from "../config/logger";
import type { FusionReadError } from "./fusion";
import { registryStore, type RegistryStorage } from "./registryStore";
import type { InvalidRpcData } from "./rpcValues";

const RANGE = 2_000;
const RANGE_LIMIT = 64;
const CHECKPOINT_LIMIT = 64;
type Header = { number: number; hash: string };
export interface RegistrationPosition {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
}
export type RegistrationPositions = ReadonlyMap<string, RegistrationPosition>;
export interface Registration<T> extends RegistrationPosition {
  id: string;
  createdAtMs: Option<number>;
  value: T;
}
type Scan<T> = Result<{ entries: Registration<T>[]; enumeration: "partial" | "complete" }, FusionReadError>;

const position = z.number().int().nonnegative();
const logSchema = z.object({
  address: addressSchema,
  topics: z.array(hashSchema).min(1).max(4),
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/),
  blockNumber: position,
  blockHash: hashSchema,
  transactionHash: hashSchema,
  transactionIndex: position,
  index: position,
  removed: z.literal(false),
});
type RegistryLog = z.infer<typeof logSchema>;
type Staged<T> = { log: RegistryLog; entry: Omit<Registration<T>, "createdAtMs"> };
type WindowResult<T> = Result<{ staged: Map<string, Staged<T>>; observed: Map<number, string> }, FusionReadError>;

export function newestRegistration(a: RegistrationPosition, b: RegistrationPosition): number {
  return b.blockNumber - a.blockNumber || b.transactionIndex - a.transactionIndex || b.logIndex - a.logIndex;
}

/** The registration events of one factory, and how to read each one. */
interface RegistrySource<T> {
  factory: string;
  deploymentBlock: number;
  topic: string;
  decode: (log: RegistryLog) => Result<T, InvalidRpcData>;
  logger: Logger;
  storage?: RegistryStorage;
}

/** One scanner per factory and execution instance. Never advance over a failed window.
 * A deep reorg can evict the retained ancestry, in which case replay starts at deployment. */
export function createRegistry<T>(
  provider: Pick<AbstractProvider, "getLogs" | "getBlock">,
  { factory, deploymentBlock, topic, decode, logger, storage }: RegistrySource<T>,
) {
  const registrations = new Map<string, Registration<T>>();
  const checkpoints: Header[] = [];
  const store = storage && registryStore(storage, factory, deploymentBlock, topic);
  let restored = false;
  function storageFailed(error: unknown): Result<never, FusionReadError> {
    logger.warn("catalog.fusion.failed", { factory, error });
    return err({ code: "REGISTRY_STORAGE" });
  }
  // Both RPC and SQLite inputs pass through the same factory-specific event decoder.
  function stage(logs: unknown[], start: number, checkpoint: Header): WindowResult<T> {
    const staged = new Map<string, Staged<T>>();
    const observed = new Map<number, string>();
    for (const input of logs) {
      const parsed = logSchema.safeParse(input);
      if (!parsed.success) return err({ code: "RPC_INVALID_DATA" });
      const log = parsed.data;
      if (
        log.blockNumber < start ||
        log.blockNumber > checkpoint.number ||
        log.address.toLowerCase() !== factory.toLowerCase() ||
        log.topics[0] !== topic
      )
        return err({ code: "RPC_INVALID_DATA" });
      const expected = log.blockNumber === checkpoint.number ? checkpoint.hash : observed.get(log.blockNumber);
      if (expected && log.blockHash !== expected) return err({ code: "BLOCK_REPLACED" });
      if (log.blockNumber !== checkpoint.number) observed.set(log.blockNumber, log.blockHash);
      const id = [factory, log.blockHash, log.index].join(":").toLowerCase();
      const previous = staged.get(id);
      if (previous) {
        if (!isDeepStrictEqual(previous.log, log)) return err({ code: "RPC_INVALID_DATA" });
        continue;
      }
      let decoded: Result<T, InvalidRpcData>;
      try {
        decoded = decode(log);
      } catch (error) {
        // ethers throws on event data that doesn't match the ABI.
        logger.warn("catalog.fusion.failed", { factory, error });
        return err({ code: "RPC_INVALID_DATA" });
      }
      if (decoded.kind === "error") return decoded;
      staged.set(id, {
        log,
        entry: {
          id,
          blockNumber: log.blockNumber,
          transactionIndex: log.transactionIndex,
          logIndex: log.index,
          value: decoded.value,
        },
      });
    }
    return ok({ staged, observed });
  }
  function commit(header: Header, staged: Map<string, Staged<T>>, times: Map<number, number>) {
    for (const [id, { entry }] of staged) {
      const time = times.get(entry.blockNumber);
      registrations.set(id, { ...entry, createdAtMs: time === undefined ? none() : some(time) });
    }
    checkpoints.push(header);
    if (checkpoints.length > CHECKPOINT_LIMIT) checkpoints.shift();
  }
  const canonical = async (header: Header, times?: Map<number, number>) => {
    const block = await provider.getBlock(header.number);
    if (block?.hash !== header.hash || block.number !== header.number) return false;
    // Reuse the canonicality reads. Several launches may share the same block.
    if (Number.isSafeInteger(block.timestamp) && block.timestamp >= 0 && Number.isSafeInteger(block.timestamp * 1000)) {
      times?.set(header.number, block.timestamp * 1000);
    }
    return true;
  };
  const scan = async (head: Header, signal?: AbortSignal): Promise<Scan<T>> => {
    try {
      if (!Number.isSafeInteger(head.number) || head.number < deploymentBlock || !isHexString(head.hash, 32))
        return err({ code: "RPC_INVALID_DATA" });
      if (signal?.aborted) return err({ code: "RPC_UNAVAILABLE" });
      if (store && !restored) {
        checkpoints.length = 0;
        registrations.clear();
        const replay = store.replay(({ start, end, hash, logs, times }) => {
          const header = { number: end, hash };
          const result = stage(logs, start, header);
          if (result.kind === "error" || result.value.staged.size !== logs.length) return false;
          commit(header, result.value.staged, new Map(times));
          return true;
        });
        if (replay.kind === "error") {
          if (replay.error.code === "REGISTRY_STORAGE") return storageFailed(replay.error.cause);
          // Keep the valid prefix. Replay the invalid window and all later ranges from RPC.
          logger.warn("catalog.registry.replay", { factory, code: replay.error.code });
          const rewind = store.rewind(checkpoints.at(-1)?.number ?? deploymentBlock - 1);
          if (rewind.kind === "error") return storageFailed(rewind.error.cause);
        }
        restored = true;
      }
      let count = checkpoints.length;
      while (count > 0) {
        if (signal?.aborted) return err({ code: "RPC_UNAVAILABLE" });
        const candidate = checkpoints[count - 1];
        if (candidate.number <= head.number && (await canonical(candidate))) break;
        count--;
      }
      let previous = checkpoints[count - 1];
      const through = previous?.number ?? deploymentBlock - 1;
      if (count < checkpoints.length) {
        const rewind = store?.rewind(through);
        if (rewind?.kind === "error") return storageFailed(rewind.error.cause);
        checkpoints.length = count;
        for (const [id, entry] of registrations) if (entry.blockNumber > through) registrations.delete(id);
      }
      let start = through + 1,
        range = RANGE;
      for (let i = 0; start <= head.number && i < RANGE_LIMIT && !signal?.aborted; i++) {
        const end = Math.min(start + range - 1, head.number);
        const before = end === head.number ? head : await provider.getBlock(end);
        if (!before?.hash || !isHexString(before.hash, 32) || before.number !== end)
          return err({ code: "RPC_UNAVAILABLE" });
        const logs = await provider.getLogs({ address: factory, topics: [topic], fromBlock: start, toBlock: end });
        if (!Array.isArray(logs)) return err({ code: "RPC_INVALID_DATA" });
        if (logs.length >= 10_000) {
          if (start === end) return err({ code: "REGISTRY_LIMIT" });
          range = Math.ceil((end - start + 1) / 2);
          continue;
        }
        const header = { number: end, hash: before.hash };
        const result = stage(logs, start, header);
        if (result.kind === "error") return result;
        const { staged, observed } = result.value;
        // A provider can return stale interior logs even when the requested end is current.
        const blocks = Array.from(observed, ([number, hash]) => ({ number, hash }));
        const times = new Map<number, number>();
        for (let i = 0; i < blocks.length; i += 16) {
          if (signal?.aborted) return err({ code: "RPC_UNAVAILABLE" });
          if (!(await Promise.all(blocks.slice(i, i + 16).map((block) => canonical(block, times)))).every(Boolean))
            return err({ code: "BLOCK_REPLACED" });
        }
        if (!(await canonical(header, times)) || (previous && !(await canonical(previous)))) {
          return err({ code: "BLOCK_REPLACED" });
        }
        if (signal?.aborted) break;
        const saved = store?.append({
          start,
          end,
          hash: header.hash,
          logs: Array.from(staged.values(), (item) => item.log),
          times: [...times],
        });
        if (saved?.kind === "error") {
          restored = false;
          return storageFailed(saved.error.cause);
        }
        commit(header, staged, times);
        previous = header;
        start = end + 1;
      }
      if (!(await canonical(head))) return err({ code: "BLOCK_REPLACED" });
      return ok({
        entries: [...registrations.values()].sort(newestRegistration),
        enumeration: start > head.number ? "complete" : "partial",
      });
    } catch (error) {
      logger.warn("catalog.fusion.failed", { factory, error });
      return err({ code: "RPC_UNAVAILABLE" });
    }
  };
  // Valuation and registration readers share checkpoints but never mutate them concurrently.
  let tail: Promise<unknown> = Promise.resolve();
  return (head: Header, signal?: AbortSignal): Promise<Scan<T>> => {
    const task = tail.then(() => scan(head, signal));
    tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };
}
