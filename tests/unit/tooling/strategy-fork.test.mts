import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { strategyAddresses, strategyPin, strategyRpc, validateStrategyEnvironment } from "../../../scripts/contracts/strategy-fork.cts";
import { feeOracle } from "../../../scripts/contracts/strategy-fork-oracle.cts";
import { JsonRpcProvider, id, keccak256, toBeHex } from "ethers";
import { readJournal, save, type Journal } from "../../../scripts/contracts/strategy-journal.mts";
import { manifestSchema } from "../../../scripts/contracts/strategy-manifest.mts";
import { browserInputs, checkEnvironment, endpoint } from "../../../scripts/contracts/v6-operator-config.mts";
import { drive, reconcile, type Entry, type Journal as OperatorJournal, type Steps } from "../../../scripts/contracts/v6-operator-journal.mts";
import { withSnapshot } from "../../../scripts/contracts/v6-operator-snapshot.mts";
import { operationId } from "../../fork/v6-operator-venues.mts";

test("reviewed deployment rejects wrong chain, pin, shared preset and nonlocal endpoints before RPC", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-private-fork-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "pin.json");
  const env = { DISPOSABLE_VAULT_FORK: "1", LOCAL_BASE_RPC_URL: strategyRpc, FUSION_BASE_FORK_FILE: file };
  for (const overrides of [{ chainId: 31337 }, { blockNumber: 1 }, { blockHash: "0x" + "f".repeat(64) }]) {
    await writeFile(file, JSON.stringify({ ...strategyPin, ...overrides }));
    assert.deepEqual(await validateStrategyEnvironment(env), { kind: "error", error: "WRONG_PIN" });
  }
  await writeFile(file, JSON.stringify(strategyPin));
  assert.deepEqual(await validateStrategyEnvironment(env), { kind: "ok", value: true });
  for (const overrides of [{ DISPOSABLE_VAULT_FORK: "0" }, { LOCAL_BASE_RPC_URL: "http://127.0.0.1:8545" },
    { LOCAL_BASE_RPC_URL: "https://mainnet.base.org" }]) {
    assert.deepEqual(await validateStrategyEnvironment({ ...env, ...overrides }),
      { kind: "error", error: "DISPOSABLE_FORK_REQUIRED" });
  }
});

test("the five-way fee oracle preserves raw amounts and assigns dust to the last active leg", () => {
  const weights = [4000n, 1000n, 2000n, 1500n, 1500n];
  assert.deepEqual(feeOracle(5_000_000n, 2_000_000n, weights), {
    totalFee: 100000n, protocol: 25000n, basket: 30000n, creator: 7500n,
    avantis: 15000n, llp: 11250n, hlp: 11250n,
  });
  assert.deepEqual(feeOracle(4_999_899n, 2_000_000n, weights, true), {
    totalFee: 99998n, protocol: 24999n, basket: 0n, creator: 37499n,
    avantis: 14999n, llp: 11249n, hlp: 11252n,
  });
  assert.deepEqual(feeOracle(4_999_899n, 2_000_000n, [4000n, 1000n, 5000n, 0n, 0n]), {
    totalFee: 99998n, protocol: 24999n, basket: 30000n, creator: 7499n,
    avantis: 37500n, llp: 0n, hlp: 0n,
  });
});

test("a strategy journal rejects another fork, changed settings and corrupted receipt state", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-journal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "journal.json");
  const initial: Journal = { version: 6, configuration: id("config"), instance: id("fork"), firstBlock: 100, entries: [] };
  const pending: Journal = { ...initial, entries: [{
    name: "LLP", from: strategyAddresses.usdc, to: strategyAddresses.messenger, calldataHash: id("burn"),
    nonce: 42, before: 100, beforeHash: id("head"), submission: { state: "unresolved" },
  }] };
  save(file, pending);
  assert.deepEqual(readJournal(file, initial), { kind: "ok", value: pending });
  for (const change of [{ instance: id("other") }, { configuration: id("new") }]) {
    assert.deepEqual(readJournal(file, { ...initial, ...change }), { kind: "error", error: "FORK_OR_CONFIG_CHANGED" });
  }
  save(file, { ...pending, entries: [{ ...pending.entries[0], submission: { state: "confirmed" } }] });
  assert.deepEqual(readJournal(file, initial), { kind: "error", error: "INVALID_JOURNAL" });
});

test("the fixture manifest pins the settlement token, routes and launch bounds", () => {
  const [creator, buyer, operator, protocol, guardian, llpReceiver, hlpReceiver, factory, executor] =
    Array.from({ length: 9 }, (_, i) => "0x" + id(String(i)).slice(-40));
  const input = {
    executionVersion: 6, chainId: 31337, instance: id("fork"), upstream: strategyPin, tokens: strategyAddresses,
    creator, buyer, operator, protocol, guardian, llpReceiver, hlpReceiver, factory, executor,
    weights: [4000, 1000, 2000, 1500, 1500], control: [4000, 6000, 0, 0, 0],
    thresholds: [1000000, 1000000, 1000000], maxAmounts: [5000000, 5000000, 5000000],
    maxBridgeFees: [0, 0], depositRate: 2000000, withdrawalRate: 2000000, cap: 5000000,
    slippageBps: 100, domains: [0, 19], salts: [id("first"), id("second")], artifacts: id("build"),
  };
  assert(manifestSchema.safeParse(input).success);
  for (const change of [{ tokens: { ...strategyAddresses, usdc: creator } }, { hlpReceiver: llpReceiver },
    { domains: [19, 0] }, { slippageBps: 200 }, { cap: 5000001 }, { buyer: creator }, { executionVersion: 5 }]) {
    assert.equal(manifestSchema.safeParse({ ...input, ...change }).success, false);
  }
});

test("V6 browser operator accepts only its dedicated local endpoint and reviewed Base pin", async t => {
  const directory = await mkdtemp(join(tmpdir(), "v6-operator-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "pin.json");
  const env = { DISPOSABLE_VAULT_FORK: "1", LOCAL_BASE_RPC_URL: endpoint, FUSION_BASE_FORK_FILE: file };
  await writeFile(file, JSON.stringify(strategyPin));
  assert.deepEqual(checkEnvironment(env), { kind: "ok", value: true });
  for (const url of ["http://127.0.0.1:8545", strategyRpc, endpoint + "/other", "https://mainnet.base.org"])
    assert.equal(checkEnvironment({ ...env, LOCAL_BASE_RPC_URL: url }).kind, "error");
  assert.equal(checkEnvironment({ ...env, DISPOSABLE_VAULT_FORK: "0" }).kind, "error");
  await writeFile(file, JSON.stringify({ ...strategyPin, blockHash: id("different") }));
  assert.deepEqual(checkEnvironment(env), { kind: "error", error: "WRONG_PIN" });
});

test("operator inputs keep the signed V6 parent, independent control, leaf and wallet roles distinct", () => {
  const [factory, executor, implementation, preview, leaf, stock, clanker, operator, guardian, creator, parent, control] =
    Array.from({ length: 12 }, (_, i) => "0x" + id(String(i)).slice(-40));
  const manifest = { executionVersion: 6, chainId: 31337, schemaVersion: 1, issuanceModel: "clanker-vault",
    deploymentBlock: strategyPin.blockNumber + 1, preview, routePolicyVersion: 1, routeConfigHash: id("routes"),
    settlementToken: strategyAddresses.usdc, contracts: { factory, executor, implementation } };
  const launches = { parent, control, creator, parentTx: id("parent"), controlTx: id("control") };
  const fixture = { leaf, stock, clanker, operator, guardian };
  const input = { manifest, fixture, launches };
  assert(browserInputs.safeParse(input).success);
  for (const change of [
    { launches: { ...launches, control: leaf } }, { launches: { ...launches, controlTx: launches.parentTx } },
    { fixture: { ...fixture, guardian: operator } }, { fixture: { ...fixture, clanker: stock } },
    { manifest: { ...manifest, executionVersion: 5 } }, { manifest: { ...manifest, chainId: 8453 } },
    { manifest: { ...manifest, preview: undefined } }, { manifest: { ...manifest, routeConfigHash: "0x" } },
  ]) assert.equal(browserInputs.safeParse({ ...input, ...change }).success, false);
});

const fixtureTx = {
  hash: id("operator-tx"), from: strategyAddresses.usdc, to: strategyAddresses.messenger, nonce: 3,
  blockNumber: 13, blockHash: id("13"), transactionIndex: 0, chainId: 31337,
  value: 0, gas: 50000, gasPrice: 1, data: "0x01234567", v: 27, r: toBeHex(1, 32), s: toBeHex(2, 32),
};
const operation = operationId(strategyAddresses.avUSDC, 1, 0n);
const claim: Entry = {
  name: "LLP", from: fixtureTx.from, to: fixtureTx.to, nonce: fixtureTx.nonce,
  before: 10, beforeHash: id("10"), time: 200, fingerprint: id("review"), calldataHash: keccak256(fixtureTx.data),
  burn: { dispatcher: strategyAddresses.transmitter, operationId: operation }, submission: { state: "unresolved" },
};

// Exercise ethers' real block, transaction, log and receipt decoding without a live fork.
class Replay extends JsonRpcProvider {
  head = 13;
  reverts = 0;
  restore = true;
  logs = [{
    address: strategyAddresses.transmitter, blockNumber: 13, blockHash: fixtureTx.blockHash,
    transactionHash: fixtureTx.hash, transactionIndex: 0, index: 1, data: "0x",
    topics: [id("Dispatched(uint8,bytes32,uint32,bytes32,uint256,uint256,uint256)"), toBeHex(1, 32), operation],
  }];
  constructor() {
    super(undefined, 31337, { staticNetwork: true, cacheTimeout: -1 });
  }
  override async send(method: string, params: unknown): Promise<unknown> {
    assert(Array.isArray(params));
    switch (method) {
      case "anvil_metadata": return { instanceId: id("fork"), chainId: 31337 };
      case "eth_blockNumber": return this.head;
      case "eth_getBlockByNumber": {
        const number = params[0] === "latest" ? this.head : Number(params[0]);
        return { number, hash: id(String(number)), parentHash: id(String(number - 1)), timestamp: 500,
          difficulty: 0, gasLimit: 100000, gasUsed: 1000, extraData: "0x",
          transactions: number === 13 ? [fixtureTx] : [] };
      }
      case "eth_getTransactionByHash": return fixtureTx;
      case "eth_getTransactionReceipt": return { ...fixtureTx, status: 1, gasUsed: 500, cumulativeGasUsed: 500,
        logs: this.logs, effectiveGasPrice: 1 };
      case "eth_getLogs": return this.logs;
      case "evm_snapshot": return "0x1";
      case "evm_revert": {
        assert.deepEqual(params, ["0x1"]);
        this.reverts++;
        if (this.restore) this.head = 13;
        return this.restore;
      }
      default: assert.fail("Unexpected RPC " + method);
    }
  }
}

test("lost responses resolve past intervening blocks and reject altered calldata, replaced blocks and duplicate burns", async t => {
  const provider = new Replay();
  t.after(() => provider.destroy());
  for (const burn of [null, claim.burn]) {
    const entry = { ...claim, burn };
    const result = await reconcile(provider, entry);
    assert.equal(result.kind, "ok");
    assert.deepEqual(entry.submission, { state: "confirmed", hash: fixtureTx.hash, blockHash: fixtureTx.blockHash });
    assert.equal((await reconcile(provider, entry)).kind, "ok");
  }
  for (const change of [{ calldataHash: id("other") },
    { submission: { state: "confirmed" as const, hash: fixtureTx.hash, blockHash: id("replaced") } },
    { burn: { dispatcher: strategyAddresses.transmitter, operationId: operationId(strategyAddresses.avUSDC, 2, 0n) } },
  ]) assert.deepEqual(await reconcile(provider, { ...claim, ...change }), { kind: "error", error: "RECEIPT_MISMATCH" });
  provider.logs.push(provider.logs[0]);
  assert.deepEqual(await reconcile(provider, { ...claim }), { kind: "error", error: "DUPLICATE_BURN" });
  provider.head = 12;
  assert.deepEqual(await reconcile(provider, { ...claim, burn: null }), { kind: "error", error: "UNRESOLVED" });
});

test("closeout always restores a funded snapshot and exposes a failed revert even after a passing check", async t => {
  const directory = await mkdtemp(join(tmpdir(), "v6-snapshot-"));
  const provider = new Replay();
  t.after(() => provider.destroy());
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "open.json");
  const attempt = (fail: boolean) => withSnapshot(provider, path, id("fork"), id("config"), id("13"), async () => {
    provider.head = 14;
    if (fail) assert.fail("closeout failed");
    return { kind: "ok", value: true };
  });
  assert.deepEqual(await attempt(true), { kind: "error", error: "CLOSEOUT_VERIFICATION_FAILED" });
  assert.equal(provider.head, 13);
  assert.deepEqual(await attempt(false), { kind: "ok", value: true });
  assert.equal(provider.head, 13);
  provider.restore = false;
  assert.deepEqual(await attempt(false), { kind: "error", error: "SNAPSHOT_RESTORE_FAILED" });
  assert.equal(provider.reverts, 3);
  assert.deepEqual(await attempt(false), { kind: "error", error: "SNAPSHOT_ALREADY_OPEN" });
});

test("operator polls a cold receipt for three seconds without ever repeating the send", async t => {
  class ColdRpc extends Replay {
    override head = 10;
    sends = 0;
    reads = 0;
    override async send(method: string, params: unknown): Promise<unknown> {
      switch (method) {
        case "eth_accounts": return [fixtureTx.from];
        case "eth_getTransactionCount": return fixtureTx.nonce;
        case "eth_call": return "0x";
        case "eth_estimateGas": return 42000;
        case "eth_sendTransaction":
          this.sends++;
          this.head = 13;
          return fixtureTx.hash;
        case "eth_getTransactionReceipt":
          if (++this.reads <= 6) return null;
          break;
        case "eth_getBlockByNumber":
          if (Array.isArray(params) && params[0] === "pending") return super.send(method, ["latest"]);
      }
      return super.send(method, params);
    }
  }
  const provider = new ColdRpc();
  t.after(() => provider.destroy());
  const directory = await mkdtemp(join(tmpdir(), "v6-cold-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal: OperatorJournal = {
    version: 6, configuration: id("config"), instance: id("fork"), firstBlock: 10, firstHash: id("10"),
    review: null, entries: [],
  };
  const ctx = { provider, stage: "test", time: 0, blockTag: 10, checks: {} };
  async function* steps(): Steps {
    const receipt = yield { name: "LLP", from: fixtureTx.from, to: fixtureTx.to, data: fixtureTx.data,
      burn: { dispatcher: strategyAddresses.transmitter, operationId: operation }, review: { operation } };
    assert.equal(receipt.hash, fixtureTx.hash);
    return { kind: "ok", value: true };
  }
  for (const mode of ["review", "execute", "inspect", "execute"] as const) {
    const result = await drive(ctx, journal, join(directory, "journal.json"), mode, steps());
    assert.equal(result.kind, "ok");
    assert.equal(provider.sends, mode === "review" ? 0 : 1);
  }
  assert(provider.reads >= 7);
  assert.equal(journal.entries.length, 1);
  assert.equal(journal.entries[0].submission.state, "confirmed");
});
