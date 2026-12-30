import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { numberToHex } from "viem";
import { z } from "zod";
import { batch } from "../creation.js";
import { blockHash } from "../sources.js";
import type { Request } from "./archive.js";
import { decodeClankerLaunch, deployments, type LaunchLog } from "./events.js";
import { header, quantity, type Window } from "./window.js";

const txBlock = header.extend({ transactions: z.array(blockHash) });
const receipts = z.array(
  z.object({
    blockHash,
    blockNumber: quantity,
    transactionHash: blockHash,
    transactionIndex: quantity,
    status: z.enum(["0x1", "0x0"]),
    logs: batch,
  }),
);
type Failure = { code: "INCOMPLETE_RECEIPTS" | "ARCHIVE_UNAVAILABLE" | "INVALID_LAUNCH_RANGE" };
const invalid = err({ code: "INCOMPLETE_RECEIPTS" } as const);
export function checkReceipts(block: unknown, input: unknown): Result<LaunchLog[], Failure> {
  const parsed = txBlock.safeParse(block);
  const all = receipts.safeParse(input);
  if (!parsed.success || !all.success) return invalid;
  const { hash, number, transactions } = parsed.data;
  if (new Set(transactions).size !== transactions.length || all.data.length !== transactions.length) return invalid;
  const launches: LaunchLog[] = [];
  let cursor = 0;
  for (const [index, tx] of all.data.entries()) {
    if (
      tx.blockHash !== hash ||
      tx.blockNumber !== number ||
      tx.transactionHash !== transactions[index] ||
      tx.transactionIndex !== index ||
      (tx.status !== "0x1" && tx.logs.length)
    )
      return invalid;
    for (const entry of tx.logs) {
      if (
        entry.blockHash !== hash ||
        Number(entry.blockNumber) !== number ||
        entry.transactionHash !== tx.transactionHash ||
        Number(entry.transactionIndex) !== index ||
        Number(entry.logIndex) !== cursor++
      )
        return invalid;
      if (
        !deployments.some((d) => d.factory === entry.address) ||
        !deployments.some((d) => d.tokenCreatedTopic === entry.topics[0])
      )
        continue;
      if (decodeClankerLaunch(entry).kind === "error") return invalid;
      launches.push(entry);
    }
  }
  return ok(launches);
}

export async function blockEvidence(request: Request, window: Window, height: number) {
  const block = await request("eth_getBlockByNumber", [numberToHex(height), false]);
  if (block.kind === "error") return block;
  const parsed = txBlock.safeParse(block.value);
  if (
    !parsed.success ||
    parsed.data.number !== height ||
    parsed.data.timestamp <= window.cutoff ||
    parsed.data.timestamp > window.pin.timestamp ||
    (height === window.pin.number && parsed.data.hash !== window.pin.hash) ||
    (height === window.start.number && parsed.data.hash !== window.start.hash)
  )
    return invalid;
  if (!parsed.data.transactions.length) return ok({ header: parsed.data, logs: [] as LaunchLog[] });
  const full = await request("eth_getBlockReceipts", [numberToHex(height)]);
  if (full.kind === "error") return full;
  const logs = checkReceipts(block.value, full.value);
  if (logs.kind === "error") return logs;
  return ok({ header: parsed.data, logs: logs.value });
}

// Confirm all delivered logs against the canonical block. A provider can cap
// results at a round count without reporting an error, even in one block.
export async function readLogs(
  request: Request,
  window: Window,
  from: number,
  to: number,
): Promise<Result<LaunchLog[], Failure>> {
  const invalidRange = err({ code: "INVALID_LAUNCH_RANGE" } as const);
  if (from < window.start.number || to > window.pin.number || to < from || to - from >= 10) return invalidRange;
  const raw = await request("eth_getLogs", [
    {
      address: window.sources.map((d) => d.factory),
      topics: [[...new Set(window.sources.map((d) => d.tokenCreatedTopic))]],
      fromBlock: numberToHex(from),
      toBlock: numberToHex(to),
    },
  ]);
  const parsed = batch.safeParse(raw.kind === "ok" ? raw.value : []);
  if (!parsed.success) return invalidRange;
  const entries = parsed.data;
  const selected = new Map<string, LaunchLog>();
  for (const entry of entries) {
    const height = Number(entry.blockNumber);
    const key = height + ":" + entry.logIndex;
    if (
      height < from ||
      height > to ||
      decodeClankerLaunch(entry).kind === "error" ||
      (selected.has(key) && !isDeepStrictEqual(selected.get(key), entry))
    )
      return invalidRange;
    selected.set(key, entry);
  }
  if (raw.kind === "ok" && entries.length < 1000 && (!entries.length || entries.length % 10 !== 0))
    return ok([...selected.values()]);
  if (from === to) {
    const proof = await blockEvidence(request, window, from);
    if (proof.kind === "error") return proof;
    if (entries.some((row) => !proof.value.logs.some((log) => isDeepStrictEqual(row, log)))) return invalid;
    return ok(proof.value.logs);
  }
  const mid = Math.floor((from + to) / 2);
  const left = await readLogs(request, window, from, mid);
  if (left.kind === "error") return left;
  const right = await readLogs(request, window, mid + 1, to);
  if (right.kind === "error") return right;
  const logs = [...left.value, ...right.value];
  if (entries.some((row) => !logs.some((log) => isDeepStrictEqual(row, log)))) return invalid;
  return ok(logs);
}
