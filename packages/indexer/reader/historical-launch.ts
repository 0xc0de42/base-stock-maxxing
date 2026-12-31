import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Hash } from "viem";
import { z } from "zod";
import { deployments, decodeClankerLaunch, type Launch } from "../src/base/events.js";
import { header, quantity } from "../src/base/window.js";
import { batch, eventId } from "../src/creation.js";
import { blockHash, type ForkPin } from "../src/sources.js";

const receipt = z.object({
  status: z.literal("0x1"),
  transactionHash: blockHash,
  transactionIndex: quantity.pipe(z.int().max(2_147_483_647)),
  blockNumber: quantity,
  blockHash,
  logs: batch,
});
const canonical = header.extend({ transactions: z.array(blockHash) });
const invalid = err({ code: "INVALID_HISTORICAL_LAUNCH" } as const);

export type Hint = { address: string; transaction: Hash; deployedAt?: number };
export type HistoricalFailure = {
  code: "INVALID_HISTORICAL_LAUNCH" | "POST_PIN" | "POST_PIN_HINT" | "UNSUPPORTED_FACTORY";
};

export type HistoricalLaunch = {
  eventId: Hash;
  blockNumber: number;
  blockHash: Hash;
  timestamp: number;
  transaction: Hash;
  transactionIndex: number;
  logIndex: number;
  launch: Launch;
};

// The transaction hash is only a locator. Bind the receipt to its exact slot
// in the canonical block and require one matching, approved launch event.
export async function historicalLaunch(
  scope: string,
  pin: ForkPin,
  hint: Hint,
  raw: unknown,
  readBlock: (height: number) => Promise<unknown>,
): Promise<Result<HistoricalLaunch, HistoricalFailure>> {
  if (raw === null && hint.deployedAt !== undefined) {
    const anchor = header.safeParse(await readBlock(pin.blockNumber));
    if (
      anchor.success &&
      anchor.data.number === pin.blockNumber &&
      anchor.data.hash === pin.blockHash &&
      hint.deployedAt > anchor.data.timestamp
    )
      return err({ code: "POST_PIN_HINT" });
  }
  const parsed = receipt.safeParse(raw);
  if (!parsed.success) return invalid;
  const { transactionHash, transactionIndex, blockNumber, blockHash, logs } = parsed.data;
  if (transactionHash !== hint.transaction.toLowerCase()) return invalid;
  if (blockNumber > pin.blockNumber) return err({ code: "POST_PIN" });
  if (blockNumber === pin.blockNumber && blockHash !== pin.blockHash) return invalid;
  if (logs.length && !logs.some((entry) => deployments.some((d) => d.factory === entry.address)))
    return err({ code: "UNSUPPORTED_FACTORY" });
  const matches: { launch: Launch; logIndex: number; eventId: Hash }[] = [];
  let prior = -1;
  for (const entry of logs) {
    const logIndex = Number(entry.logIndex);
    if (
      entry.blockHash !== blockHash ||
      entry.transactionHash !== transactionHash ||
      Number(entry.blockNumber) !== blockNumber ||
      Number(entry.transactionIndex) !== transactionIndex ||
      logIndex > 2_147_483_647 ||
      (prior >= 0 && logIndex !== prior + 1)
    )
      return invalid;
    prior = logIndex;
    const decoded = decodeClankerLaunch(entry);
    if (decoded.kind === "ok" && decoded.value.token === hint.address)
      matches.push({
        launch: decoded.value,
        logIndex,
        eventId: eventId(scope, blockHash, transactionHash, {
          ...entry,
          logIndex,
        }),
      });
  }
  if (matches.length !== 1) return invalid;
  const block = canonical.safeParse(await readBlock(blockNumber));
  if (
    !block.success ||
    block.data.number !== blockNumber ||
    block.data.hash !== blockHash ||
    block.data.transactions[transactionIndex] !== transactionHash
  )
    return invalid;
  return ok({
    ...matches[0],
    blockNumber,
    blockHash,
    transaction: transactionHash,
    transactionIndex,
    timestamp: block.data.timestamp,
  });
}
