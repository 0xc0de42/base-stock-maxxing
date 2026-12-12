import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { getAddress, isAddress, keccak256, type JsonRpcProvider, type JsonRpcSigner, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";

export const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
export const address = z.string().refine(isAddress).transform((input): string => getAddress(input));
const index = z.number().int().nonnegative();
const submission = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unresolved") }),
  z.strictObject({ state: z.literal("submitted"), hash }),
  z.strictObject({ state: z.literal("confirmed"), hash, blockHash: hash }),
  z.strictObject({ state: z.literal("reverted"), hash, blockHash: hash }),
]);
const entry = z.strictObject({
  name: z.string().min(1), from: address, to: address.nullable(), calldataHash: hash,
  nonce: index, before: index, beforeHash: hash, submission,
});
export const journalSchema = z.strictObject({
  version: z.literal(6), instance: hash, configuration: hash,
  firstBlock: index, entries: z.array(entry),
});
type Entry = z.infer<typeof entry>;
export type Journal = z.infer<typeof journalSchema>;
export type Step = {
  name: string;
  signer: JsonRpcSigner;
  to: string | null;
  data: string;
  review: Record<string, unknown>;
};
export const json = (value: unknown) => JSON.stringify(value, (_, v: unknown) =>
  typeof v === "bigint" ? v.toString() : v, 2);

export function save(path: string, value: unknown) {
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, json(value) + "\n", { flush: true, mode: 0o600 });
  renameSync(temporary, path);
}

export function readJournal(path: string, initial: Journal): Result<Journal, "INVALID_JOURNAL" | "FORK_OR_CONFIG_CHANGED"> {
  if (!existsSync(path)) return ok(initial);
  try {
    const parsed = journalSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return err("INVALID_JOURNAL");
    if (parsed.data.instance !== initial.instance || parsed.data.configuration !== initial.configuration)
      return err("FORK_OR_CONFIG_CHANGED");
    return ok(parsed.data);
  } catch {
    return err("INVALID_JOURNAL");
  }
}

export async function instanceId(provider: JsonRpcProvider): Promise<Option<string>> {
  const metadata: unknown = await provider.send("anvil_metadata", []);
  const found = z.object({ instanceId: hash, chainId: z.literal(31337) }).safeParse(metadata);
  return found.success ? some(found.data.instanceId) : none();
}

type Failure = "FORK_CHANGED" | "REVIEW_CHANGED" | "UNRESOLVED" | "REVERTED" | "SIMULATION_FAILED"
  | "RPC_OR_STORAGE_FAILURE" | "RECEIPT_MISMATCH" | "OVERSIZED_DEPLOYMENT" | "UNSUBMITTED";

// A missing response may still mean the node mined the transaction. Never send
// twice. This private fork mines one transaction per block with no other writers.
async function reconcile(provider: JsonRpcProvider, row: Entry): Promise<Result<TransactionReceipt, Failure>> {
  const saved = row.submission;
  let txHash: string;
  if (saved.state === "unresolved") {
    const next = await provider.getBlock(row.before + 1, true);
    const candidate = next?.prefetchedTransactions.find(tx => tx.from === row.from && tx.nonce === row.nonce);
    if (!candidate) return err("UNRESOLVED");
    txHash = candidate.hash;
  } else txHash = saved.hash;
  const tx = await provider.getTransaction(txHash);
  const receipt = await provider.getTransactionReceipt(txHash);
  if (!tx || !receipt || receipt.status === null) return err("UNRESOLVED");
  if (tx.chainId !== 31337n || tx.from !== row.from || tx.nonce !== row.nonce || tx.to !== row.to ||
      keccak256(tx.data) !== row.calldataHash || tx.value !== 0n || receipt.blockNumber !== row.before + 1 ||
      ("blockHash" in saved && saved.blockHash !== receipt.blockHash) ||
      (await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash)
    return err("RECEIPT_MISMATCH");
  row.submission = { state: receipt.status === 1 ? "confirmed" : "reverted", hash: txHash, blockHash: receipt.blockHash };
  return receipt.status === 1 ? ok(receipt) : err("REVERTED");
}

export async function runStep(
  provider: JsonRpcProvider, journal: Journal, path: string, position: number, before: number,
  step: Step, mode: "execute" | "review" | "inspect",
): Promise<Result<TransactionReceipt, Failure>> {
  try {
    const instance = await instanceId(provider);
    const block = await provider.getBlock(before);
    if (instance.kind === "none" || instance.value !== journal.instance || !block?.hash)
      return err("FORK_CHANGED");
    const intent = {
      name: step.name, from: step.signer.address, to: step.to, calldataHash: keccak256(step.data),
      before, beforeHash: block.hash,
    };
    let row = journal.entries[position];
    if (row) {
      if (row.name !== intent.name || row.from !== intent.from || row.to !== intent.to ||
          row.calldataHash !== intent.calldataHash || row.before !== before || row.beforeHash !== block.hash)
        return err("REVIEW_CHANGED");
    } else {
      if (mode === "inspect") return err("UNSUBMITTED");
      if (step.to === null && (step.data.length - 2) / 2 > 49152) return err("OVERSIZED_DEPLOYMENT");
      const nonce = await provider.getTransactionCount(intent.from, "pending");
      const tx = { from: intent.from, to: step.to, data: step.data, nonce, chainId: 31337 };
      if (before !== await provider.getBlockNumber()) return err("FORK_CHANGED");
      let gas: bigint;
      try {
        await provider.call(tx);
        gas = await provider.estimateGas(tx);
      } catch {
        return err("SIMULATION_FAILED");
      }
      console.log(json({ ...intent, nonce, gas, ...step.review }));
      if (mode === "review") return err("UNSUBMITTED");
      row = { ...intent, nonce, submission: { state: "unresolved" } };
      journal.entries.push(row);
      save(path, journal);
      try {
        const submitted = await step.signer.sendUncheckedTransaction({ ...tx, gasLimit: gas * 12n / 10n });
        row.submission = { state: "submitted", hash: submitted };
        save(path, journal);
      } catch {
        return err("UNRESOLVED");
      }
    }
    const result = await reconcile(provider, row);
    if (mode === "execute") save(path, journal);
    return result;
  } catch {
    return err("RPC_OR_STORAGE_FAILURE");
  }
}
