import type { JsonRpcProvider } from "ethers";
import { z } from "zod";
import { hashSchema } from "@fusion/catalog-contracts";
import { depositFactories, type ForkedVaultDeployment } from "./deployment";
import type { FusionCollection } from "./fusion";
import { accountTrades } from "./basketTrades";
import { readWindows, type HistorySource } from "./basketJournal";
import { applyBasketHistory, sampleMarks } from "./basketPerformance";
import { ANVIL_CHAIN_ID } from "../config/constants";
import type { Logger } from "../config/logger";

/** Whose trades to read, from which block, and the file that keeps them. */
interface HistoryScope {
  file: string;
  instance: string;
  factories: string[];
  start: number;
  logger: Logger;
}

export async function collectHistory(
  collection: FusionCollection,
  source: HistorySource,
  { file, instance, factories, start, logger }: HistoryScope,
): Promise<FusionCollection> {
  const head = collection.checkpoint;
  if (!head || head.number < start) return collection;
  const key = JSON.stringify([instance, collection.execution, factories, start]);
  const scan = await readWindows(source, { file, key, start, head, sampled: sampleMarks(collection) });
  if (scan.kind === "error") {
    if (scan.error.code === "HISTORY_UNAVAILABLE") logger.warn("catalog.history.failed", { error: scan.error.cause });
    return collection;
  }
  const endMs = head.timestamp * 1000;
  const times = new Map(scan.value.flatMap((w) => w.blocks.map((b) => [b.number, b.timestamp * 1000] as const)));
  const ledger = accountTrades(
    scan.value.flatMap((w) => w.logs),
    new Set(factories),
    times,
    endMs,
  );
  if (ledger.kind === "error") return collection;
  const samples = scan.value.flatMap((w) => w.marks.map((mark) => ({ mark, atMs: w.head.timestamp * 1000 })));
  const result = applyBasketHistory(collection, ledger.value, samples);
  return result.kind === "ok" ? result.value : collection;
}

export async function projectBasketHistory(
  collection: FusionCollection,
  manifest: ForkedVaultDeployment,
  provider: JsonRpcProvider,
  { file, logger }: { file: string; logger: Logger },
): Promise<FusionCollection> {
  const deployments = depositFactories(manifest);
  const identity = z.object({ chainId: z.literal(ANVIL_CHAIN_ID), instanceId: hashSchema });
  try {
    const before = identity.safeParse(await provider.send("anvil_metadata", []));
    if (!before.success || (manifest.instance && before.data.instanceId !== manifest.instance)) return collection;
    const result = await collectHistory(
      collection,
      {
        block: (height) => provider.getBlock(height),
        logs: (fromBlock, toBlock, topics) => provider.getLogs({ fromBlock, toBlock, topics: [topics] }),
      },
      {
        file,
        instance: before.data.instanceId,
        factories: deployments.map((d) => d.contracts.factory.toLowerCase()),
        start: Math.min(...deployments.map((d) => d.deploymentBlock)),
        logger,
      },
    );
    const after = identity.safeParse(await provider.send("anvil_metadata", []));
    return after.success && after.data.instanceId === before.data.instanceId ? result : collection;
  } catch (error) {
    logger.warn("Fusion history RPC unavailable", { name: error instanceof Error ? error.name : "unknown" });
    return collection;
  }
}
