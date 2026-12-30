import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { custom, http, type EIP1193Parameters, type Transport } from "viem";
import { z } from "zod";
import type { IndexerSettings } from "../settings.js";
import { batch, validateFactoryBatch } from "./creation.js";
import { creationTopic, decodeLocalLog, executorTopics, launchTopic, vaultTopics } from "./events.js";
import { activeExecutor, blockHash, contractAddress, type LocalSource } from "./sources.js";

const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/)
  .transform(BigInt);
const query = z.object({
  address: z.union([contractAddress, z.array(contractAddress)]).optional(),
  topics: z.array(z.union([blockHash, z.array(blockHash), z.null()])).optional(),
  blockHash: blockHash.optional(),
  fromBlock: quantity.optional(),
  toBlock: quantity.optional(),
});
type InvalidBatch = { code: "INVALID_LOG_BATCH" | "INVALID_EVENT_LOG" };

export function validateLocalBatch(
  request: unknown,
  response: unknown,
  sources: LocalSource[],
): Result<unknown[], InvalidBatch> {
  const invalid = err({ code: "INVALID_LOG_BATCH" } as const);
  const logs = batch.safeParse(response);
  const filter = query.safeParse(request);
  if (!logs.success || !filter.success || !Array.isArray(response)) return invalid;
  const { address, topics, blockHash, fromBlock, toBlock } = filter.data;
  if (
    blockHash
      ? fromBlock !== undefined || toBlock !== undefined
      : fromBlock === undefined || toBlock === undefined || fromBlock > toBlock
  )
    return invalid;
  const addresses = typeof address === "string" ? [address] : address;
  const executor = activeExecutor(sources);
  const seen = new Map<string, z.output<typeof batch>[number]>();
  const deduped: unknown[] = [];
  for (const [i, entry] of logs.data.entries()) {
    const height = BigInt(entry.blockNumber);
    if (
      (fromBlock !== undefined && height < fromBlock) ||
      (toBlock !== undefined && height > toBlock) ||
      (blockHash && entry.blockHash !== blockHash) ||
      (addresses && !addresses.includes(entry.address)) ||
      topics?.some(
        (topic, j) =>
          topic !== null && (typeof topic === "string" ? topic !== entry.topics[j] : !topic.includes(entry.topics[j])),
      )
    )
      return invalid;
    const key = entry.blockHash + ":" + entry.logIndex;
    const previous = seen.get(key);
    if (previous) {
      if (!isDeepStrictEqual(previous, entry)) return invalid;
      continue;
    }
    seen.set(key, entry);
    deduped.push(response[i]);
    const source = sources.find((item) => item.contracts.factory === entry.address);
    const topic = entry.topics[0];
    if (source && (topic === creationTopic || topic === launchTopic)) {
      if (height < BigInt(source.deploymentBlock) || (source.issuanceModel === "native") !== (topic === launchTopic))
        return invalid;
    } else if (executor && executor.executor === entry.address && executorTopics.has(topic)) {
      if (height < BigInt(executor.deploymentBlock)) return invalid;
    } else if (!addresses || !vaultTopics.has(topic)) {
      // The live merged filter also sees unregistered emitters (including
      // ERC-721 Transfer). Authenticate them against the block receipts and
      // the verified vault/escrow tables before advancing coverage.
      continue;
    }
    const checked = decodeLocalLog(entry);
    if (checked.kind === "error") return checked;
  }
  return ok(deduped);
}

export function localTransport(settings: IndexerSettings): Transport {
  const rpc = http(settings.rpcUrl, { retryCount: 0, timeout: 10_000 })({});
  return custom({
    async request(request: EIP1193Parameters): Promise<unknown> {
      const response: unknown = await rpc.request(request);
      if (request.method !== "eth_getLogs") return response;
      const checked =
        settings.mode === "fixture"
          ? validateFactoryBatch(response, settings.factory)
          : validateLocalBatch(
              Array.isArray(request.params) ? request.params[0] : undefined,
              response,
              settings.sources,
            );
      // A failed transport request must reject so Ponder retries the range.
      if (checked.kind === "error") throw new Error(checked.error.code);
      return checked.value ?? response;
    },
  });
}
