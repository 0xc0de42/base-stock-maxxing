import { checkAppBlock } from "../../../scripts/demo/seed/app-block";
import test from "node:test";
import assert from "node:assert/strict";
import { SeedClient } from "../../../scripts/demo/seed-client";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import { Interface, ZeroAddress, ZeroHash, toBeHex, toQuantity, type JsonRpcProvider, type TransactionRequest } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import { mineBatch, parallel, waves, type Prepared } from "../../../scripts/demo/seed/batches";
import { isInterruption } from "../../../scripts/demo/batch/interruption";
import { dependencies } from "../../../scripts/demo/curated/stages";
import { recipes } from "../../../scripts/demo/curated/recipes";
import { nested } from "../../../scripts/demo/curated/collection";

test("waves fill available capacity and isolate conflicting pools without serializing independent trades", () => {
  const jobs = [["A"], ["a", "B"], ["B"], ["C"], ["D"]];
  assert.deepEqual(waves(jobs, 2, job => job), [[jobs[0], jobs[2]], [jobs[1], jobs[3]], [jobs[4]]]);
  assert.throws(() => waves(jobs, 0, row => row));
});

test("all curated parents use the underlying pools of their children as dependencies", () => {
  const parents = recipes.filter(nested);
  assert.equal(parents.length, 1);
  for (const row of parents) {
    const locks = dependencies(row, recipes);
    for (const pick of row.picks) if (pick.kind === "child") {
      const child = recipes.find(other => other.key === pick.key);
      assert(child && !nested(child));
      assert(dependencies(child, recipes).every(pool => locks.includes(pool)));
    }
  }
  const wavesOfTrades = waves(recipes, 8, row => dependencies(row, recipes));
  assert(wavesOfTrades.some(wave => wave.length > 1));
  assert.equal(wavesOfTrades.flat().length, recipes.length);
  for (const wave of wavesOfTrades) {
    const locks = wave.flatMap(row => [...new Set(dependencies(row, recipes))]);
    assert.equal(new Set(locks).size, locks.length);
  }
});

test("a failed read drains running work and blocks later stages", async () => {
  const finished: number[] = [];
  await assert.rejects(parallel([1, 2, 3], 2, async id => {
    if (id === 1) throw new Error("blocked");
    await new Promise(resolve => setTimeout(resolve, 5));
    finished.push(id);
  }), /blocked/);
  assert.deepEqual(finished, [2]);
});

function fixture(failure?: "nonce" | "submission" | "foreign" | "head" | "replacement" | "balance" | "gas" | "visitor", debit = 0n) {
  const trace: string[] = [];
  let automatic = true, mined = false, requests = 0;
  const hashes: string[] = [];
  const timestamps: number[] = [];
  const call = { from: ZeroAddress, to: ZeroAddress, data: "0x1234", gasLimit: failure === "gas" ? 101n : 40n };
  let logRequests = 0;
  const rpc = testDouble<JsonRpcProvider>({
    getLogs: async () => { logRequests++; return []; },
    call: async () => toBeHex(100n - (mined && failure !== "balance" ? debit * 2n : 0n), 32),
    getTransactionCount: async (_: string, tag: string) => failure === "nonce" && tag === "pending" ? 8 : 7,
    getBlock: async () => mined ? { number: 2, hash: "block2", timestamp: timestamps.at(-1), parentHash: "block1",
      transactions: failure === "visitor" ? [...hashes, toBeHex(99, 32)] : hashes, prefetchedTransactions: hashes.map((hash, i) => ({ ...call, hash, nonce: 7 + i,
        chainId: 31337n, value: 0n })) } :
      { hash: ++requests > 1 && failure === "head" ? "changed" : "block1", number: 1, timestamp: 10, gasLimit: 100n },
    getTransactionReceipt: async (hash: string) => ({ hash, status: 1, blockHash: "block2" }),
    send: async (method: string, params: unknown[]) => {
      switch (method) {
        case "anvil_metadata": return { chainId: 31337, instanceId: ZeroHash, forkedNetwork: { forkBlockNumber: 1 } };
        case "eth_chainId": return failure === "foreign" ? "0x2105" : "0x7a69";
        case "eth_getBlockByNumber": return { transactions: [] };
        case "anvil_getAutomine": return automatic;
        case "evm_setNextBlockTimestamp": timestamps.push(Number(params[0])); return;
        case "evm_setAutomine": automatic = Boolean(params[0]); trace.push("automine " + automatic); return;
        case "eth_sendTransaction": {
          trace.push("send");
          if (failure === "submission") throw new Error("lost response");
          assert(!automatic);
          const hash = toBeHex(hashes.length + 1, 32);
          hashes.push(hash);
          return hash;
        }
        case "evm_mine": mined = true; trace.push("mine"); return;
        default: assert.fail(method);
      }
    },
  });
  const job = async (): Promise<Prepared> => ({ call, debit,
    before(nonce) { trace.push("intent " + nonce); }, sent() { trace.push("hash"); },
    async confirmed() { trace.push("confirmed"); } });
  return { rpc, job, logRequests: () => logRequests, run: () => mineBatch(rpc, ZeroAddress, failure === "replacement" ? toBeHex(1, 32) : ZeroHash, [job, job]), trace, timestamps };
}

test("two same-sender writes reserve ordered nonces and persist both hashes before a single mine", async () => {
  const { run, trace } = fixture();
  await run();
  assert.deepEqual(trace, ["automine false", "intent 7", "send", "hash", "intent 8", "send", "hash",
    "mine", "automine true", "confirmed", "confirmed"]);
});

test("wrong network, changed head and pending wallet block all submissions", async () => {
  for (const error of ["nonce", "foreign", "head", "replacement"] as const) {
    const { run, trace } = fixture(error);
    await assert.rejects(run());
    assert.deepEqual(trace, []);
  }
});

test("only a moved head leaves a block worth another attempt", async () => {
  const interrupted = async (failure: Parameters<typeof fixture>[0], debit?: bigint) =>
    fixture(failure, debit).run().then(() => assert.fail("expected a failure"), isInterruption);
  assert.equal(await interrupted("head"), true, "another block arrived between the review and the submission");
  assert.equal(await interrupted("visitor"), true, "a visitor's transaction joined the block");
  for (const failure of ["nonce", "foreign", "replacement", "gas"] as const)
    assert.equal(await interrupted(failure), false, failure);
  assert.equal(await interrupted("balance", 10n), false, "balance");
});

test("lost submission response restores automining without repeating or advancing the wallet", async () => {
  const { run, trace } = fixture("submission");
  await assert.rejects(run(), /lost response/);
  assert.deepEqual(trace, ["automine false", "intent 7", "send", "automine true"]);
});

test("trade blocks keep the reviewed timestamp and reconcile the entire wallet debit", async () => {
  const batch = fixture(undefined, 10n);
  await batch.run();
  assert.equal(batch.timestamps.at(-1), 10);
  const changed = fixture("balance", 10n);
  await assert.rejects(changed.run(), /USDC delta/);
  assert(!changed.trace.includes("confirmed"));
});

test("a transaction larger than the block limit never reaches the wallet", async () => {
  const { run, trace } = fixture("gas");
  await assert.rejects(run(), /exceeds block gas limit/);
  assert.deepEqual(trace, []);
});

test("a gas split reuses the fitting prefix and re-prices the suffix at the next head", async () => {
  const { rpc, job, trace, logRequests } = fixture();
  const counts = [0, 0, 0];
  // Stop at the second review so this fixture only needs one mined block.
  const jobs = counts.map((_, i) => async (): Promise<Prepared> => {
    counts[i]++;
    if (counts[i] > 1) throw new Error("second review");
    return { ...await job(), async confirmed(receipt, batch) {
      assert.equal(batch.tx.hash, receipt.hash);
      assert.equal(batch.parent.hash, "block1");
      assert.equal(batch.mined.hash, "block2");
      await batch.transfers(ZeroAddress, ZeroHash);
    } };
  });
  await assert.rejects(mineBatch(rpc, ZeroAddress, ZeroHash, jobs), /second review/);
  assert.deepEqual(counts, [1, 1, 2]);
  assert.equal(trace.filter(action => action === "send").length, 2);
  assert.equal(logRequests(), 1);
});

const address = (n: number) => asAddress(toBeHex(n, 20));
const seedClient = (rpc: JsonRpcProvider) => new SeedClient({
  schemaVersion: 1, chainId: 31337, settlementToken: address(1), deploymentBlock: 1,
  contracts: { factory: address(2), implementation: address(3), executor: address(4) },
  issuanceModel: "clanker-vault", executionVersion: 5, preview: address(5), routePolicyVersion: 1,
}, rpc);

test("exact stock quotes share one amount at one hash and clear on replacement", async () => {
  const head = { number: 8, hash: toBeHex(1, 32), timestamp: 10 };
  const replacement = { ...head, hash: toBeHex(2, 32) };
  let calls = 0;
  const rpc = testDouble<JsonRpcProvider>({
    getBlock: async () => replacement,
    getRpcTransaction: (tx: TransactionRequest) => ({ to: String(tx.to), data: String(tx.data) }),
    send: async (method: string) => {
      assert.equal(method, "eth_call");
      return toBeHex(++calls, 32) + "0".repeat(128);
    },
  });
  const client = seedClient(rpc);
  const quote = (amount: bigint, block = head, pool = address(7)) =>
    client.cost(address(6), { kind: "aerodrome", pool }, amount, block);
  assert.deepEqual(await Promise.all([quote(2n), quote(2n)]), [1n, 1n]);
  assert.equal(await quote(3n), 2n);
  assert.equal(await quote(2n, replacement), 3n);
  assert.equal(await quote(2n, head, address(8)), 4n);
  await assert.rejects(client.unchanged(head), /snapshot changed/);
  assert.equal(await quote(2n), 5n);
});

test("a seed trade is priced in the block that will mine it, on the reviewed state and timestamp", async () => {
  const head = { number: 73278319, hash: toBeHex(1, 32), timestamp: 1797859783 };
  const quoter = new Interface(["function quoteExactInputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
    "function quoteExactOutputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)"]);
  // On the fork, block 73278320 charged a fee of 200 where the same state read as block 73278319 said 100.
  const answer = (data: string, number: number) => {
    const name = quoter.parseTransaction({ data })?.name;
    assert(name);
    const [near, next] = name === "quoteExactOutputSingleV3" ? [242503n, 242527n] : [242527n, 242503n];
    return quoter.encodeFunctionResult(name, [number > head.number ? next : near, 0n, 0n]);
  };
  const rpc = testDouble<JsonRpcProvider>({
    call: async (tx: TransactionRequest) =>answer(String(tx.data), Number(tx.blockTag)),
    getRpcTransaction: (tx: TransactionRequest) => ({ to: String(tx.to), data: String(tx.data) }),
    send: async (method: string, params: unknown[]) => {
      assert.equal(method, "eth_call");
      const [tx, state, accounts, block] = params;
      assert.equal(state, toQuantity(head.number), "the state stays pinned to the reviewed head");
      assert.deepEqual(accounts, {});
      assert.deepEqual(block, { number: toQuantity(head.number + 1), time: toQuantity(head.timestamp) });
      assert(tx && typeof tx === "object" && "data" in tx);
      return answer(String(tx.data), head.number + 1);
    },
  });
  const client = seedClient(rpc), route = { kind: "aerodrome" as const, pool: address(7) };
  assert.equal(await client.cost(address(6), route, 1000n, head), 242527n);
  assert.equal(await client.proceeds(address(6), route, 1000n, head), 242503n);
});

test("seed reads wait for the public reader and stop immediately on conflicting evidence", async () => {
  const head = { number: 10, hash: ZeroHash };
  const heights: number[] = [];
  const app = { async getBlock(height: number) {
    heights.push(height);
    if (heights.length === 1) throw Object.assign(new Error(), { info: { responseStatus: "502 Bad Gateway" } });
    return heights.length === 2 ? head : { hash: toBeHex(1, 32) };
  } };
  assert.deepEqual(await checkAppBlock(app, head), { kind: "ok", value: undefined });
  assert.deepEqual(await checkAppBlock(app, head), { kind: "error", error: { code: "APP_FORK_MISMATCH", height: 10 } });
  assert.deepEqual(await checkAppBlock(app, { number: 10, hash: null }),
    { kind: "error", error: { code: "APP_BLOCK_UNAVAILABLE", height: 10 } });
  assert.deepEqual(heights, [10, 10, 10]);
  await assert.rejects(checkAppBlock(app, head, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(heights.length, 3);
});
