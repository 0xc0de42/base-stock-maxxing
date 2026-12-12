import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { id, keccak256, type JsonRpcProvider, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { address, hash, instanceId, journalSchema, json, save } from "./strategy-journal.mts";
import type { Context } from "./v6-operator-config.mts";

const index = z.number().int().nonnegative();
const burn = z.object({ dispatcher: address, operationId: hash });
const rowSchema = journalSchema.shape.entries.element.extend({
  to: address, time: index, fingerprint: hash, burn: burn.nullable(),
});
const schema = journalSchema.extend({
  firstHash: hash, entries: z.array(rowSchema),
  review: z.object({ position: index, time: index, fingerprint: hash }).nullable(),
});
export type Journal = z.infer<typeof schema>;
export type Entry = z.infer<typeof rowSchema>;
export type Operation = {
  name: string; from: string; to: string; data: string; review: Record<string, unknown>;
  burn?: z.infer<typeof burn>; expectedReturn?: string;
};
export type Steps = AsyncGenerator<Operation, Result<true, string>, TransactionReceipt>;
export type Mode = "review" | "execute" | "inspect" | "closeout";
type RunContext = Pick<Context, "provider" | "stage" | "time" | "blockTag" | "checks">;
const dispatched = id("Dispatched(uint8,bytes32,uint32,bytes32,uint256,uint256,uint256)");

export function readOperations(path: string, instance: string, configuration: string):
    Result<Option<Journal>, "INVALID_JOURNAL" | "FORK_OR_CONFIG_CHANGED"> {
  if (!existsSync(path)) return ok(none());
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return err("INVALID_JOURNAL");
    const j = parsed.data;
    if (j.instance !== instance || j.configuration !== configuration) return err("FORK_OR_CONFIG_CHANGED");
    if (j.entries.some((row, i) => i < j.entries.length - 1 && row.submission.state !== "confirmed") ||
        (j.review && j.review.position > j.entries.length)) return err("INVALID_JOURNAL");
    return ok(some(j));
  } catch {
    return err("INVALID_JOURNAL");
  }
}

type Resolution = "UNRESOLVED" | "RECEIPT_MISMATCH" | "REVERTED" | "FORK_CHANGED" | "DUPLICATE_BURN";

// A browser transaction can mine anywhere between the intent and its receipt.
// A missing response never grants permission to resubmit, even with an unused nonce.
export async function reconcile(provider: JsonRpcProvider, row: Entry): Promise<Result<TransactionReceipt, Resolution>> {
  const saved = row.submission;
  if ((await provider.getBlock(row.before))?.hash !== row.beforeHash) return err("FORK_CHANGED");
  let candidate = saved.state === "unresolved" ? undefined : saved.hash;
  const head = await provider.getBlockNumber();
  if (head <= row.before) return err("UNRESOLVED");
  if (row.burn) {
    const logs = await provider.getLogs({
      address: row.burn.dispatcher, topics: [dispatched, null, row.burn.operationId],
      fromBlock: row.before + 1, toBlock: head,
    });
    if (logs.length > 1) return err("DUPLICATE_BURN");
    if (candidate && logs.length && logs[0].transactionHash !== candidate) return err("RECEIPT_MISMATCH");
    candidate ??= logs[0]?.transactionHash;
  }
  for (let height = row.before + 1; !candidate && height <= head; height++) {
    const block = await provider.getBlock(height, true);
    if (!block) return err("UNRESOLVED");
    candidate = block.prefetchedTransactions.find(tx => tx.from === row.from && tx.nonce === row.nonce)?.hash;
  }
  if (!candidate) return err("UNRESOLVED");
  const [tx, receipt] = await Promise.all([provider.getTransaction(candidate), provider.getTransactionReceipt(candidate)]);
  if (!tx || !tx.blockHash || !receipt || receipt.status === null) return err("UNRESOLVED");
  if (tx.chainId !== 31337n || tx.value !== 0n || tx.nonce !== row.nonce || tx.from !== row.from || tx.to !== row.to ||
      tx.hash !== candidate || receipt.hash !== candidate || receipt.from !== row.from || receipt.to !== row.to ||
      keccak256(tx.data) !== row.calldataHash || tx.blockHash !== receipt.blockHash || receipt.blockNumber <= row.before ||
      ("blockHash" in saved && saved.blockHash !== receipt.blockHash) ||
      (await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash) return err("RECEIPT_MISMATCH");
  if (receipt.status === 1 && row.burn && receipt.logs.filter(log => log.address === row.burn?.dispatcher &&
      log.topics[0] === dispatched && log.topics[2] === row.burn?.operationId).length !== 1) return err("RECEIPT_MISMATCH");
  row.submission = { state: receipt.status === 1 ? "confirmed" : "reverted", hash: candidate, blockHash: receipt.blockHash };
  return receipt.status === 1 ? ok(receipt) : err("REVERTED");
}

// Cold fork reads may keep a transaction pending for several seconds. Poll
// only the read path, including when the node never returned a hash.
async function confirm(provider: JsonRpcProvider, row: Entry): Promise<Result<TransactionReceipt, Resolution>> {
  const pending = row.submission.state === "unresolved" || row.submission.state === "submitted";
  const until = Date.now() + 30_000;
  for (;;) {
    const result = await reconcile(provider, row);
    if (result.kind === "ok" || result.error !== "UNRESOLVED" || !pending || Date.now() >= until) return result;
    await delay(500);
  }
}

export function receiptDetails(r: TransactionReceipt) {
  return {
    hash: r.hash, block: r.blockNumber, blockHash: r.blockHash, index: r.index, from: r.from, to: r.to,
    gas: r.gasUsed, status: r.status,
    logs: r.logs.map(({ index, address, data, topics }) => ({ index, address, data, topics })),
  };
}

async function prepare(ctx: RunContext, journal: Journal, path: string, mode: Mode, step: Operation, fingerprint: string):
    Promise<Result<Option<Entry>, string>> {
  if (mode === "inspect") return err("INCOMPLETE_JOURNAL");
  const { provider } = ctx;
  const before = await provider.getBlock("latest");
  if (!before?.hash) return err("FORK_CHANGED");
  const nonce = await provider.getTransactionCount(step.from, "pending");
  if (await provider.getTransactionCount(step.from, before.number) !== nonce) return err("PENDING_TRANSACTION");
  const tx = { from: step.from, to: step.to, data: step.data, nonce, chainId: 31337 };
  let gas: bigint;
  try {
    const output = await provider.call(tx);
    if (step.expectedReturn !== undefined && output !== step.expectedReturn) return err("QUOTE_CHANGED");
    gas = await provider.estimateGas(tx);
  } catch {
    return err("SIMULATION_FAILED");
  }
  const row: Entry = {
    name: step.name, from: step.from, to: step.to, nonce, calldataHash: keccak256(step.data),
    before: before.number, beforeHash: before.hash, time: ctx.time, fingerprint,
    burn: step.burn ?? null, submission: { state: "unresolved" },
  };
  const instance = await instanceId(provider);
  if (instance.kind === "none" || instance.value !== journal.instance ||
      (await provider.getNetwork()).chainId !== 31337n || (await provider.getBlock("latest"))?.hash !== before.hash)
    return err("FORK_CHANGED");
  const position = journal.entries.length;
  if (mode === "review") {
    journal.review = { position, time: ctx.time, fingerprint };
    save(path, journal);
    console.log(json({ name: step.name, from: step.from, to: step.to, nonce, gas, fingerprint, ...step.review }));
    return ok(none());
  }
  if (mode === "execute" && (!journal.review ||
      (journal.review.position === position && journal.review.fingerprint !== fingerprint))) return err("REVIEW_REQUIRED");
  const signer = await provider.getSigner(row.from);
  journal.entries.push(row);
  save(path, journal);
  let response: unknown;
  try {
    response = await signer.sendUncheckedTransaction({ ...tx, gasLimit: gas * 12n / 10n });
  } catch {
    // The durable unresolved intent is the only authority for recovery.
    return ok(some(row));
  }
  const submitted = hash.safeParse(response);
  if (submitted.success) {
    row.submission = { state: "submitted", hash: submitted.data };
    save(path, journal);
  }
  return ok(some(row));
}

export async function drive(ctx: RunContext, journal: Journal, path: string, mode: Mode, steps: Steps):
    Promise<Result<"reviewed" | "verified", string>> {
  const { provider } = ctx;
  if ((await provider.getBlock(journal.firstBlock))?.hash !== journal.firstHash) return err("FORK_CHANGED");
  ctx.blockTag = journal.firstBlock;
  let previous: Option<TransactionReceipt> = none();
  for (let i = 0; ; i++) {
    const saved = journal.entries[i];
    const reviewed = mode === "execute" && journal.review?.position === i ? journal.review.time : undefined;
    const timestamp = saved?.time ?? reviewed ?? (await provider.getBlock("pending"))?.timestamp;
    if (!timestamp) return err("NO_CLOCK");
    ctx.time = timestamp;
    const next = previous.kind === "some" ? await steps.next(previous.value) : await steps.next();
    if (next.done) {
      if (next.value.kind === "error") return next.value;
      return i === journal.entries.length ? ok("verified") : err("UNEXPECTED_JOURNAL_ENTRIES");
    }
    const step = next.value;
    ctx.stage = step.name;
    const fingerprint = id(json(step));
    let row: Entry;
    if (saved) {
      if (saved.fingerprint !== fingerprint || saved.name !== step.name || saved.before < ctx.blockTag ||
          saved.to !== step.to || saved.from !== step.from || saved.calldataHash !== keccak256(step.data) ||
          json(saved.burn) !== json(step.burn ?? null)) return err("REVIEW_CHANGED");
      row = saved;
    } else {
      const prepared = await prepare(ctx, journal, path, mode, step, fingerprint);
      if (prepared.kind === "error") return prepared;
      if (prepared.value.kind === "none") return ok("reviewed");
      row = prepared.value.value;
    }
    const pending = row.submission.state;
    const result = await confirm(provider, row);
    if (mode === "execute" || mode === "closeout") save(path, journal);
    if (result.kind === "error") return result;
    const receipt = result.value;
    if (row.burn || step.name.endsWith("-approval")) {
      const lost = await reconcile(provider, { ...row, submission: { state: "unresolved" } });
      if (lost.kind !== "ok" || lost.value.hash !== receipt.hash) return err("RECOVERY_MISMATCH");
      ctx.checks[step.name + "-recovery"] = { droppedResponse: "matched", hash: receipt.hash, burn: row.burn };
    }
    ctx.checks[step.name + "-receipt"] = {
      ...receiptDetails(receipt), nonce: row.nonce, calldataHash: row.calldataHash, review: step.review, pending,
    };
    ctx.blockTag = receipt.blockNumber;
    previous = some(receipt);
    console.log(step.name, receipt.hash);
  }
}
