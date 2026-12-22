import assert from "node:assert/strict";
import { Contract, Interface, toQuantity, type Block, type JsonRpcProvider, type Log, type TransactionReceipt, type TransactionResponse } from "ethers";
import { z } from "zod";
import { hashSchema } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";

// Each caller supplies a single dependency layer. Fill the earliest available
// block with disjoint jobs. A conflict reserves one block, not every earlier one.
export function waves<T>(jobs: readonly T[], width: number, resources: (job: T) => readonly string[]) {
  assert(Number.isSafeInteger(width) && width > 0);
  const groups: { items: T[]; used: Set<string> }[] = [];
  for (const job of jobs) {
    const keys = resources(job).map(key => key.toLowerCase());
    let group = groups.find(g => g.items.length < width && keys.every(key => !g.used.has(key)));
    if (!group) {
      group = { items: [], used: new Set() };
      groups.push(group);
    }
    group.items.push(job);
    for (const key of keys) group.used.add(key);
  }
  return groups.map(group => group.items);
}

export async function parallel<T>(jobs: readonly T[], width: number, run: (job: T) => Promise<void>) {
  assert(Number.isSafeInteger(width) && width > 0);
  let next = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < jobs.length) {
      const job = jobs[next++];
      try {
        await run(job);
      } catch (cause) {
        stopped = true;
        throw cause;
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(width, jobs.length) }, worker));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export type Call = { from: string; to: string; data: string; gasLimit: bigint };
export type BatchEvidence = {
  parent: Block;
  mined: Block;
  tx: TransactionResponse;
  transfers: (token: string, topic: string) => Promise<Log[]>;
};
export type Prepared = {
  call: Call;
  // Positive for purchases, negative for sales.
  debit: bigint;
  before: (nonce: number) => void;
  sent: (hash: string) => void;
  confirmed: (receipt: TransactionReceipt, evidence: BatchEvidence) => Promise<void>;
};
type Job = () => Promise<Prepared>;
const meta = z.object({ instanceId: hashSchema, chainId: z.literal(31337), forkedNetwork: z.object({ forkBlockNumber: z.int() }) });
const pending = z.object({ transactions: z.array(hashSchema) });
const token = new Interface(INDEX_ERC20_ABI);

export async function approval(rpc: JsonRpcProvider, usdc: string, from: string, spender: string, cap: bigint,
  journal: Pick<Prepared, "before" | "sent">): Promise<Prepared> {
  const tx = { from, to: usdc, data: token.encodeFunctionData("approve", [spender, cap]) };
  const [answer, gas] = await Promise.all([rpc.call(tx), rpc.estimateGas(tx)]);
  assert.equal(token.decodeFunctionResult("approve", answer)[0], true);
  return { call: { ...tx, gasLimit: gas * 120n / 100n }, debit: 0n, ...journal,
    async confirmed() {
      assert.equal(await new Contract(usdc, INDEX_ERC20_ABI, rpc).allowance(from, spender), cap);
    } };
}

async function assertIdle(rpc: JsonRpcProvider) {
  assert.equal(await rpc.send("anvil_getAutomine", []), true, "Reconcile manual mining before seeding");
  const block = pending.parse(await rpc.send("eth_getBlockByNumber", ["pending", false]));
  assert.equal(block.transactions.length, 0, "Unexpected pending transactions");
}

export async function mineBatch(rpc: JsonRpcProvider, usdc: string, instance: string, jobs: readonly Job[], signal?: AbortSignal): Promise<void> {
  if (!jobs.length) return;
  signal?.throwIfAborted();
  const [head, info, chain] = await Promise.all([rpc.getBlock("latest"), rpc.send("anvil_metadata", []), rpc.send("eth_chainId", [])]);
  assert.equal(meta.parse(info).instanceId, instance, "Anvil instance changed since preflight");
  assert(head?.hash && BigInt(chain) === 31337n, "Expected a local Anvil fork");
  await assertIdle(rpc);
  // The fork can price a swap differently even one second later. Hold the
  // reviewed timestamp for trades. Advance time on approval-only blocks.
  await rpc.send("evm_setNextBlockTimestamp", [head.timestamp]);
  const reviews = await Promise.allSettled(jobs.map(job => job()));
  const calls = reviews.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  // Preserve review order. Only the suffix needs new quotes at the next head.
  let remaining = head.gasLimit;
  for (const item of calls) {
    assert(item.call.gasLimit > 0n && item.call.gasLimit <= head.gasLimit, "Single transaction exceeds block gas limit");
  }
  const split = calls.findIndex(item => {
    remaining -= item.call.gasLimit;
    return remaining < 0n;
  });
  if (split >= 0) calls.length = split;
  const timestamp = calls.every(item => item.debit === 0n) ? head.timestamp + 1 : head.timestamp;
  if (timestamp !== head.timestamp) await rpc.send("evm_setNextBlockTimestamp", [timestamp]);
  const payment = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const senders = Array.from(new Set(calls.map(item => item.call.from)));
  const lanes = await Promise.all(senders.map(async from => {
    const [nonce, queued, balance] = await Promise.all([rpc.getTransactionCount(from),
      rpc.getTransactionCount(from, "pending"), payment.balanceOf(from, { blockTag: head.number })]);
    assert.equal(nonce, queued, "Wallet already has pending transactions");
    const items = calls.filter(item => item.call.from === from);
    return { from, nonce, items, expected: BigInt(balance) - items.reduce((sum, item) => sum + item.debit, 0n) };
  }));
  await assertIdle(rpc);
  assert.equal(meta.parse(await rpc.send("anvil_metadata", [])).instanceId, instance);
  assert.equal((await rpc.getBlock("latest"))?.hash, head.hash, "Batch quote changed");
  signal?.throwIfAborted();
  const submitted: { item: Prepared; hash: string; nonce: number }[] = [];
  try {
    await rpc.send("evm_setAutomine", [false]);
    assert.equal(await rpc.send("anvil_getAutomine", []), false);
    assert.equal((await rpc.getBlock("latest"))?.hash, head.hash);
    await parallel(lanes, lanes.length, async lane => {
      for (const [offset, item] of lane.items.entries()) {
        const nonce = lane.nonce + offset;
        const { from, to, data, gasLimit } = item.call;
        item.before(nonce);
        const hash = hashSchema.parse(await rpc.send("eth_sendTransaction", [{
          from, to, data, gas: toQuantity(gasLimit), nonce: toQuantity(nonce), value: "0x0",
        }]));
        item.sent(hash);
        submitted.push({ item, hash, nonce });
      }
    });
    await rpc.send("evm_mine", []);
  } finally {
    await rpc.send("evm_setAutomine", [true]);
  }
  await assertIdle(rpc);
  const mined = await rpc.getBlock("latest", true);
  assert(mined?.hash && mined.parentHash === head.hash && mined.timestamp === timestamp && mined.transactions.length === calls.length,
    "Unexpected batch block. Reconcile the journal before resuming.");
  await parallel(lanes, lanes.length, async lane => {
    assert.equal(await payment.balanceOf(lane.from, { blockTag: mined.number }), lane.expected, "Unexpected batch USDC delta");
  });
  const blockHash = mined.hash;
  const logs = new Map<string, Promise<Log[]>>();
  const transfers = (token: string, topic: string) => {
    const key = token + "/" + topic;
    const prior = logs.get(key);
    if (prior) return prior;
    const request = rpc.getLogs({ address: token, blockHash, topics: [topic] });
    logs.set(key, request);
    return request;
  };
  await parallel(submitted, submitted.length, async ({ item, hash, nonce }) => {
    const tx = mined.prefetchedTransactions.find(record => record.hash === hash);
    assert(tx && tx.nonce === nonce && tx.to === item.call.to && tx.from === item.call.from &&
      tx.value === 0n && tx.data === item.call.data && tx.chainId === 31337n, "Unexpected batch transaction");
    const receipt = await rpc.getTransactionReceipt(hash);
    assert(receipt?.status === 1 && receipt.blockHash === mined.hash, "Batch receipt failed " + hash);
    await item.confirmed(receipt, { parent: head, mined, tx, transfers });
  });
  console.log("Verified batch", mined.number, calls.length, "transactions");
  if (split >= 0) await mineBatch(rpc, usdc, instance, jobs.slice(split), signal);
}
