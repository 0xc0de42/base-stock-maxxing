import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { keccak256, toQuantity, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { address, hash, json, save } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue } from "./assert-values.cts";
import { readJson, root, type BrowserFork, type Fork } from "./v6-fork.mts";

export const operations = ["parent-approval", "parent", "control-approval", "control", "buy-approval", "buy", "sell"] as const;
export type Operation = typeof operations[number];
const intentSchema = z.object({
  instance: hash, from: address, to: address, dataHash: hash, nonce: z.number().int().nonnegative(),
  before: z.object({ number: z.number().int().positive(), hash }),
});
type Intent = z.infer<typeof intentSchema>;
export const launchesFile = root + "/launches.json";

export function exclusive(file: string, value: unknown) {
  writeFileSync(file, json(value) + "\n", { flag: "wx", flush: true, mode: 0o600 });
}

// One immutable claim per operation, shared across attempts on this instance.
// A crash on either side of send leaves a claim even without a response hash.
export async function broadcast(fork: BrowserFork, directory: string, operation: Operation,
  tx: { from: string; to: string; data: string; gas?: string; nonce?: string },
  checked: { block: { hash: string }; nonceHint?: number }) {
  const before = await fork.head();
  assert.equal(before.hash, checked.block.hash, "STALE_WALLET_REQUEST");
  const nonce = await fork.rpc.getTransactionCount(tx.from, before.number);
  assert.equal(checked.nonceHint, nonce, "WALLET_NONCE_CHANGED");
  assert.equal(await fork.rpc.getTransactionCount(tx.from, "pending"), nonce);
  if (tx.nonce !== undefined) assert.equal(BigInt(tx.nonce), BigInt(nonce));
  const intent: Intent = { instance: fork.identity.instance, from: tx.from, to: tx.to,
    dataHash: keccak256(tx.data), nonce, before };
  const prefix = directory + "/" + operation;
  exclusive(prefix + "-intent.json", intent);
  // No redirect or automatic retry for a write. Forward only reviewed fields.
  const response = await fetch(fork.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json" }, body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "eth_sendTransaction", params: [{
        from: tx.from, to: tx.to, data: tx.data, gas: tx.gas, chainId: "0x7a69", value: "0x0", nonce: toQuantity(nonce),
      }],
    }) });
  assert(response.ok);
  const result = z.object({ id: z.literal(1), jsonrpc: z.literal("2.0"), result: hash }).parse(await response.json());
  exclusive(prefix + "-submitted.json", result.result);
  return result.result;
}

async function findMined(rpc: JsonRpcProvider, intent: Intent) {
  const head = await rpc.getBlockNumber();
  // Recover lost responses by nonce, then require an exact calldata match.
  for (let n = intent.before.number + 1; n <= head; n++) {
    const block = await rpc.getBlock(n, true);
    assert(block);
    const tx = block.prefetchedTransactions.find(candidate => candidate.from === intent.from && candidate.nonce === intent.nonce);
    if (tx) return tx.hash;
  }
  assert.fail("UNRESOLVED_WRITE");
}

export async function receiptOf(fork: BrowserFork, directory: string, operation: Operation, replay = false) {
  const prefix = directory + "/" + operation;
  const intent = intentSchema.parse(readJson(prefix + "-intent.json"));
  assert.equal(intent.instance, fork.identity.instance);
  const { rpc } = fork;
  assert.equal((await rpc.getBlock(intent.before.number))?.hash, intent.before.hash);
  const txHash = existsSync(prefix + "-submitted.json")
    ? hash.parse(readJson(prefix + "-submitted.json")) : await findMined(rpc, intent);
  const receipt = replay ? await rpc.getTransactionReceipt(txHash) : await rpc.waitForTransaction(txHash, 1, 30_000);
  const tx = await rpc.getTransaction(txHash);
  assert(receipt && tx);
  if (!replay) save(prefix + "-receipt.json", { transaction: tx.toJSON(), receipt: receipt.toJSON() });
  assert.equal(tx.chainId, 31337n);
  assert.equal(tx.value, 0n);
  assert.equal(tx.nonce, intent.nonce);
  assert.equal(tx.from, intent.from);
  assert.equal(tx.to, intent.to);
  assert.equal(keccak256(tx.data), intent.dataHash);
  assert.equal(receipt.hash, txHash);
  assert.equal(receipt.from, tx.from);
  assert.equal(receipt.to, tx.to);
  assert.equal(receipt.status, 1);
  assert.equal(receipt.blockHash, tx.blockHash);
  assert(receipt.blockNumber > intent.before.number);
  const block = await rpc.getBlock(receipt.blockNumber);
  assert.equal(block?.hash, receipt.blockHash);
  assert.deepEqual(block?.transactions, [txHash], "Balance deltas require an isolated transaction block");
  return { receipt, tx };
}

export async function inspectExisting(fork: Fork, directory: string) {
  const prior = operations.filter(operation => existsSync(directory + "/" + operation + "-intent.json"));
  if (!prior.length) {
    assert(!existsSync(launchesFile), "EXISTING_LAUNCHES");
    return false;
  }
  const start = await fork.head();
  const verified = new Map<Operation, string>();
  const launched = new Map<Operation, string>();
  for (const operation of prior) {
    const { receipt } = await receiptOf(fork, directory, operation, true);
    const recorded = directory + "/" + operation + "-receipt.json";
    if (existsSync(recorded)) {
      const saved = z.object({ receipt: z.object({ hash, blockHash: hash }) }).parse(readJson(recorded));
      assert.equal(saved.receipt.hash, receipt.hash);
      assert.equal(saved.receipt.blockHash, receipt.blockHash);
    }
    console.log("V6 read-only inspection", operation, receipt.blockNumber, receipt.hash);
    verified.set(operation, receipt.hash);
    if (operation === "parent" || operation === "control") {
      const { factory, identity } = fork;
      assert.equal(receipt.from, identity.creator);
      assert.equal(receipt.to, identity.manifest.contracts.factory);
      const topic = factory.interface.getEvent("PortfolioCreated")?.topicHash;
      const logs = receipt.logs.filter(item => item.address === receipt.to && item.topics[0] === topic);
      assert.equal(logs.length, 1);
      const event = factory.interface.decodeEventLog("PortfolioCreated", logs[0].data, logs[0].topics);
      assert.equal(event.creator, identity.creator);
      assert.equal(event.vault, event.token);
      launched.set(operation, addressValue(event.vault));
    }
  }
  assert.deepEqual(await fork.head(), start);
  assert.equal(prior.length, operations.length, "INCOMPLETE_RUN_NO_RESUBMISSION");
  const result = z.object({ status: z.literal("passed"), launches: z.object({
    parent: address, control: address, creator: address, parentTx: hash, controlTx: hash,
  }) }).parse(readJson(directory + "/result.json"));
  assert.deepEqual(readJson(launchesFile), result.launches);
  assert.equal(result.launches.creator, fork.identity.creator);
  assert.equal(result.launches.parent, launched.get("parent"));
  assert.equal(result.launches.control, launched.get("control"));
  assert.equal(result.launches.parentTx, verified.get("parent"));
  assert.equal(result.launches.controlTx, verified.get("control"));
  return true;
}
