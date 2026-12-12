import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { ZeroAddress, AbiCoder, encodeBytes32String, id, Interface, keccak256, type AbstractProvider, type Signer } from "ethers";
import type { Reader, ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import type { PreparedAction } from "../../../frontend/src/fusion/live/types.ts";
import type { LaunchEvidence, LaunchEvent } from "../../../frontend/src/fusion/live/launchReceipt.ts";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { FACTORY_ABI, VAULT_ABI } from "../../../frontend/src/fusion/live/abi.ts";
import { openVerifiedLaunch } from "../../../frontend/src/fusion/create/openVerifiedLaunch.ts";
import { testDouble } from "../../helpers/test-double.cts";

const compiled = buildSync({
  stdin: { resolveDir: new URL("../../../frontend/src/fusion/live/", import.meta.url).pathname,
    contents: ["recovery", "journal", "review", "launchReceipt", "units"].map(name => 'export * from "./' + name + '";').join("\n") },
  platform: "node", bundle: true, format: "cjs", write: false, external: ["ethers"],
});
const loaded = { exports: {} as typeof import("../../../frontend/src/fusion/live/recovery.ts") &
  typeof import("../../../frontend/src/fusion/live/journal.ts") & typeof import("../../../frontend/src/fusion/live/review.ts") &
  typeof import("../../../frontend/src/fusion/live/launchReceipt.ts") & typeof import("../../../frontend/src/fusion/live/units.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
const { trackedTransaction, trackedOutcome, retryLaunch, PendingLaunch, readEntries, journalScope, hashValue, recoverTransactions, reviewAction,
  subscribeLaunchEvidence, validEntry } = loaded.exports;
const account = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const share = "0x4444444444444444444444444444444444444444";
const erc = new Interface(["function approve(address,uint256)", "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
const block = { number: 100, hash: id("review"), timestamp: 1000 };
const mined = { number: 102, hash: id("mined"), timestamp: 1004 };
const transactionHash = id("tx");
const approve: ReviewedStep = { account, review: id("commitment"), step: "approval", block, expiresAt: 1150,
  call: { to: token, data: erc.encodeFunctionData("approve", [factory, 50n]), value: 0n } };
const approvalLogs = [{ address: token, ...erc.encodeEventLog("Approval", [account, factory, 50n]) }];

function harness(review = approve, logs = approvalLogs) {
  const state = { sends: 0, outcome: "mined", available: true, deployment: id("factory"), canonical: mined.hash,
    height: 102, nonce: 5, observed: "", hash: transactionHash, data: review.call.data, to: review.call.to, account: String(account) };
  const transaction = () => ({ hash: state.hash, nonce: state.nonce, chainId: 31337n, blockHash: mined.hash, from: account,
    blockNumber: mined.number, data: state.data, to: state.to, value: review.call.value });
  const receipt = () => ({ ...transaction(), status: 1, logs });
  const provider = testDouble<AbstractProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (height: number | string) => {
      if (height === 5) return { number: 5, hash: state.deployment };
      if (height === 102 || height === "latest") return { ...mined, hash: state.canonical,
        number: height === "latest" ? state.height : 102, prefetchedTransactions: [transaction()] };
      return { ...block, number: height };
    },
    getBlockNumber: async () => state.height,
    getTransactionCount: async (_account: string, tag: string | number) =>
      tag === "pending" || !state.available || (typeof tag === "number" && tag < 102) ? 5 : state.nonce + 1,
    getTransaction: async (hash: string) => hash === state.hash ? transaction() : null,
    getTransactionReceipt: async (hash: string) => state.available && hash === state.hash ? receipt() : null,
  });
  const reader: Reader = { provider, manifest: {
    schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 5,
    settlementToken: token, contracts: { factory, executor: factory, implementation: share },
  } };
  const history = async () => readEntries(provider, await journalScope(reader, account));
  const signer = testDouble<Signer>({
    getAddress: async () => state.account, provider, sendTransaction: async () => {
      state.sends++;
      state.observed = (await history())[0]?.status ?? "missing";
      if (state.outcome === "unknown") throw new Error("lost response");
      if (state.outcome === "rejected") throw Object.assign(new Error("wallet rejected"), { code: 4001 });
      return { hash: transactionHash, nonce: state.nonce, wait: async () => {
        if (!state.available) throw new Error("offline");
        return receipt();
      } };
    },
  });
  return { reader, state, history, signer, review, submit: (step = review) => trackedTransaction(reader, step, signer, () => {}),
    launch: () => trackedOutcome(reader, review, signer, () => {}) };
}

test("only the exact reset and allowance are exposed until a fully funded review exists", () => {
  const request = { kind: "depositQuote" as const, vault: share, shares: 9n, maxQuote: 50n } as const;
  const abi = new Interface(["function depositQuote(uint256,uint256,uint256)"]);
  const body: Omit<PreparedAction,"id"> = {
    kind: request.kind, request, binding: { account, block, factory, chainId: 31337, requestHash: hashValue(request), expiresAt: 1150 },
    transaction: { to: share, value: 0n, data: abi.encodeFunctionData(request.kind, [9n, 50n, 1150n]) as `0x${string}` },
    approvals: [{ token: { address: token, decimals: 6, symbol: "T", name: "T" }, spender: share, amount: 50n, balance: 70n, allowance: 2n }],
    simulation: "needs-approval", preview: {}, blockers: [], warnings: [],
  };
  assert.deepEqual(reviewAction({ ...body, id: hashValue(body) }), { kind: "approvalRequired", steps: [
    { token, spender: share, kind: "reset", amount: 0n }, { token, spender: share, kind: "approve", amount: 50n },
  ] });
  body.approvals[0].allowance = 0n;
  assert.deepEqual(reviewAction({ ...body, id: hashValue(body) }), { kind: "approvalRequired", steps: [
    { token, spender: share, kind: "approve", amount: 50n },
  ] });
  body.approvals[0].allowance = 50n;
  assert.equal(reviewAction({ ...body, id: hashValue(body) }).kind, "blocked");
  body.simulation = "passed";
  const prepared = { ...body, id: hashValue(body) };
  assert.equal(reviewAction(prepared).kind, "readyToSubmit");
  prepared.transaction.value = 5n;
  assert.equal(reviewAction(prepared).kind, "blocked");
});

test("a rejected approval releases its reservation and an ambiguous send stays locked until reconciled", async () => {
  const { reader, state, history, submit } = harness();
  state.outcome = "rejected";
  await assert.rejects(submit(), /rejected/);
  assert.equal((await history()).length, 0);
  state.outcome = "unknown";
  state.available = false;
  await assert.rejects(submit(), /outcome unknown/);
  assert.equal(state.observed, "unknown");
  await assert.rejects(submit({ ...approve, review: id("another") }), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /unresolved/);
    assert(error.message.includes(`Account ${account}, step approval.`));
    assert.match(error.message, /No transaction hash was recorded/);
    return true;
  });
  await recoverTransactions(reader, account);
  assert.equal((await history())[0].status, "unknown");
  state.available = true;
  await recoverTransactions(reader, account);
  const [resolved] = await history();
  assert.equal(resolved.status, "confirmed");
  assert.deepEqual(resolved.hashes, [transactionHash]);
  assert.equal(state.sends, 2);
  assert.equal(validEntry(resolved), true);
  assert.equal(validEntry({ ...resolved, hashes: ["malformed"] }), false);
});

test("receipt lookup failure preserves a submitted hash and recovery is isolated by fork and account", async () => {
  const { reader, state, history, submit } = harness();
  state.available = false;
  await assert.rejects(submit(), /Tracking continues/);
  const [saved] = await history();
  assert.deepEqual(saved.hashes, [transactionHash]);
  state.available = true;
  state.deployment = id("other fork");
  await recoverTransactions(reader, account);
  assert.equal((await history()).length, 0);
  state.deployment = id("factory");
  await recoverTransactions(reader, share);
  assert.equal((await history())[0].status, "pending");
  await recoverTransactions(reader, account);
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(state.sends, 1);
});

test("same nonce replacement preserves both hashes and confirms only an identical reviewed call", async () => {
  for (const outcome of ["confirmed", "replaced", "cancelled"]) {
    const { state, submit, history, reader } = harness();
    state.available = false;
    await assert.rejects(submit(), /Tracking continues/);
    state.hash = id("replacement");
    if (outcome === "replaced") state.data = erc.encodeFunctionData("approve", [share, 80n]);
    if (outcome === "cancelled") { state.to = account; state.data = "0x"; }
    state.available = true;
    await recoverTransactions(reader, account);
    const [row] = await history();
    assert.equal(row.status, outcome);
    assert.deepEqual(row.hashes, [transactionHash, state.hash]);
    assert.equal(state.sends, 1);
  }
});

test("changed account and lagging RPC reject before signing", async () => {
  const { state, submit, history } = harness();
  state.account = share;
  await assert.rejects(submit(), /wallet/);
  state.account = account;
  state.height = block.number - 1;
  await assert.rejects(submit(), /review block/);
  assert.equal(state.sends, 0);
  assert.equal((await history()).length, 0);
});

test("native in-kind receipt minimum includes both strategy cash and the settlement basket constituent", async () => {
  const vault = new Interface(VAULT_ABI);
  const transfers = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  for (const delivered of [25n, 24n]) {
    const step: ReviewedStep = { ...approve, step: "redeemInKind", call: { to: share, value: 0n,
      data: vault.encodeFunctionData("redeemInKind", [1n, [20n], 25n, 1150n]) } };
    const logs = [{ address: share, ...vault.encodeEventLog("RedeemedInKind", [account, 1n, [20n], 5n]) },
      { address: token, ...transfers.encodeEventLog("Transfer", [share, account, delivered]) }];
    const { reader, submit, history } = harness(step, logs);
    reader.manifest = testDouble<import("../../../frontend/src/fusion/live/types.ts").DeploymentManifest>({
      chainId: 31337, venue: "clanker", contracts: { factory }, settlementToken: token, deploymentBlock: 5,
    });
    if (delivered === 25n) {
      await submit();
      assert.equal((await history())[0].status, "confirmed");
    } else {
      await assert.rejects(submit(), /does not verify the reviewed delivery/);
      assert.equal((await history())[0].status, "pending");
      assert.deepEqual((await history())[0].hashes, [transactionHash]);
    }
  }
});

const nativeVault = "0x5555555555555555555555555555555555555555";
function nativeLaunch(seed = 80n, creatorShares = 20n, cap = 100n) {
  const registry = new Interface(FACTORY_ABI), vault = new Interface(VAULT_ABI);
  const pool = [token, share, 0, 10, factory];
  const poolId = keccak256(AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], pool));
  const data = registry.encodeFunctionData("createVaultInKind", [
    [[token], [45n], [[]]], ["Portfolio", "P", "ipfs://P", id("salt"), cap, 80n, 20n, 50n, 1150n, "0x"], [10000, 0, 0, 0n],
  ]);
  const fixture = harness({ ...approve, step: "create", launch: { vault: nativeVault, share }, call: { to: factory, value: 0n, data } },
    [{ address: factory, ...registry.encodeEventLog("PortfolioLaunched",
      [account, nativeVault, share, poolId, seed, creatorShares, encodeBytes32String("CLANKER_V5")]) }]);
  fixture.reader.manifest = {
    chainId: 31337, venue: "clanker", settlementToken: token, deploymentBlock: 5, maxSupply: "100", native: {},
    contracts: { factory, executor: factory, adapter: factory, implementation: nativeVault, guard: factory, inventory: share },
  };
  const reads = { registrations: 0, unavailable: false };
  const replies: Record<string, unknown[]> = { predictVault: [nativeVault], isVault: [true], vaultOf: [nativeVault],
    token: [share], constituents: [[token]], pool };
  fixture.reader.provider.call = async tx => {
    assert.equal(tx.blockTag, mined.number);
    const abi = tx.to === factory ? registry : vault;
    const parsed = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(parsed);
    if (parsed.name === "isVault") {
      reads.registrations++;
      if (reads.unavailable) throw new Error("Registration read unavailable.");
    }
    return abi.encodeFunctionResult(parsed.name, replies[parsed.name]);
  };
  return { ...fixture, reads };
}

test("native launch returns the published canonical evidence once and rejects wrong supply or creator delivery", async () => {
  const events: LaunchEvent[] = [];
  const unsubscribe = subscribeLaunchEvidence(e => events.push(e));
  try {
    for (const invalid of [nativeLaunch(79n), nativeLaunch(80n, 19n), nativeLaunch(80n, 80n), nativeLaunch(80n, 20n, 101n)]) {
      await assert.rejects(invalid.launch(), /verification failed/);
      assert.equal((await invalid.history())[0].status, "pending");
      assert.equal(events.length, 0);
    }
    const { reader, launch, reads, state } = nativeLaunch();
    reader.provider.getTransactionReceipt = async () => { throw new Error("Unexpected duplicate receipt read."); };
    const { evidence } = await launch();
    assert.ok(evidence);
    assert.equal(evidence.share, share);
    assert.equal(evidence.vault, nativeVault);
    assert.equal(evidence.block.hash, mined.hash);
    assert.deepEqual(events, [{ state: "verified", evidence }]);
    assert.equal(reads.registrations, 1);
    assert.equal(state.sends, 1);
  } finally { unsubscribe(); }
});

test("a delayed launch is retried read-only against the original wallet and fork, even after background recovery", async () => {
  for (const automatic of [false, true]) {
    const { reader, state, history, launch, reads } = nativeLaunch();
    reads.unavailable = true;
    const pending: unknown = await launch().catch((error: unknown) => error);
    assert.ok(pending instanceof PendingLaunch);
    assert.equal((await history())[0].status, "pending");
    await assert.rejects(retryLaunch(reader, share, pending), /wallet and deployment/);
    state.deployment = id("different fork");
    await assert.rejects(retryLaunch(reader, account, pending), /wallet and deployment/);
    state.deployment = id("factory");
    reads.unavailable = false;
    if (automatic) {
      await recoverTransactions(reader, account);
      reads.unavailable = true;
    }
    const evidence = await retryLaunch(reader, account, pending);
    assert.equal(evidence.share, share);
    assert.equal((await history())[0].status, "confirmed");
    assert.equal(reads.registrations, 2);
    assert.equal(state.sends, 1);
  }
});

test("both launch models open the verified share before a stalled refresh and ignore stale wallet or factory results", () => {
  for (const issuanceModel of ["inventory", "deposit"] as const) {
    const evidence: LaunchEvidence = { issuanceModel, account, chainId: 31337, factory, share, hash: transactionHash, block: mined,
      vault: issuanceModel === "deposit" ? share : nativeVault };
    const calls: string[] = [];
    const reader = { manifest: { chainId: 31337, contracts: { factory } } };
    const host: Parameters<typeof openVerifiedLaunch>[0] = {
      wallet: { address: account, isConnected: true, isWrongNetwork: false },
      indexClient: issuanceModel === "deposit" ? testDouble(reader) : undefined,
      liveBackend: testDouble(reader),
      open: destination => calls.push(destination),
      refresh: () => { calls.push("refresh"); return new Promise<void>(() => {}); },
    };
    assert.equal(openVerifiedLaunch(host, { ...evidence, account: token }), false);
    assert.equal(openVerifiedLaunch(host, { ...evidence, factory: token }), false);
    assert.equal(openVerifiedLaunch(host, { ...evidence, chainId: 8453 }), false);
    assert.equal(openVerifiedLaunch(host, evidence), true);
    assert.deepEqual(calls, [share, "refresh"]);
  }
});

test("deposit launch verifies the registered vault, funding and canonical block, and invalidates on reorg", async () => {
  const registry = new Interface(INDEX_FACTORY_ABI), vault = new Interface(INDEX_VAULT_ABI);
  const route = [0, [], [], []];
  const data = registry.encodeFunctionData("createPortfolio", [["Portfolio", "P", "ipfs://P", id("salt"),
    [token], [45n], [route], 50n, 1150n]]);
  const shares = 45n * 10n ** 12n;
  const mint = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  const logs = [{ address: share, ...mint.encodeEventLog("Transfer", [ZeroAddress, account, shares]) },
    { address: factory, ...registry.encodeEventLog("PortfolioCreated", [account, share, share, shares, 45n]) },
    { address: share, ...vault.encodeEventLog("Deposited", [account, shares, 45n, [45n]]) }];
  const { state, launch, history, reader } = harness({ ...approve, step: "create", launch: { vault: share, share },
    call: { to: factory, value: 0n, data } }, logs);
  const replies = new Map<string, unknown>([["predictVault", share], ["isVault", true], ["vaultOf", share], ["creator", account],
    ["factory", factory], ["executor", factory], ["settlementToken", token], ["constituents", [token]], ["executionRoute", route]]);
  reader.provider.call = async tx => {
    assert.equal(tx.blockTag, mined.number);
    const abi = tx.to === factory ? registry : vault;
    const parsed = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(parsed);
    return abi.encodeFunctionResult(parsed.name, [replies.get(parsed.name)]);
  };
  const events: LaunchEvent[] = [];
  const unsubscribe = subscribeLaunchEvidence(e => events.push(e));
  try {
    const { evidence } = await launch();
    assert.deepEqual(evidence, events[0].evidence);
    assert.equal(events[0].state, "verified");
    assert.equal(events[0].evidence.share, share);
    assert.equal(events[0].evidence.vault, share);
    assert.equal(events[0].evidence.block.hash, mined.hash);
    state.canonical = id("reorg");
    state.available = false;
    await recoverTransactions(reader, account);
    assert.equal(events[1].state, "reorged");
    assert.equal((await history())[0].status, "reorged");
    assert.equal(state.sends, 1);
  } finally { unsubscribe(); }
})

test("a normal retry reconciles a mined approval despite a temporary receipt outage", async () => {
  const { reader, state, submit, history } = harness();
  state.available = false;
  await assert.rejects(submit(), /Tracking continues/);
  const [stale] = await history();
  state.available = true;
  const read = reader.provider.getTransactionReceipt.bind(reader.provider);
  let reads = 0;
  reader.provider.getTransactionReceipt = async hash => {
    if (!reads++) throw Object.assign(new Error("RPC temporarily unavailable"), { code: "TIMEOUT" });
    return read(hash);
  };
  const receipt = await submit({ ...approve, review: id("refreshed") });
  assert.equal(receipt.hash, transactionHash);
  assert.equal(state.sends, 1);
  assert.equal(reads, 2);
  const result = await loaded.exports.saveEntry(reader.provider, stale);
  assert.deepEqual(result, { kind: "error", error: { code: "STALE" } });
  assert.equal((await history())[0].status, "confirmed");
});

test("the recorded submitted nonce wins over the hint, and all recorded hashes remain recoverable", async () => {
  const { reader, state, submit, history } = harness();
  state.nonce = 24;
  state.available = false;
  await assert.rejects(submit(), /Tracking continues/);
  await assert.rejects(submit(), /Queued nonce 24/);
  const [entry] = await history();
  assert.equal(entry.nonceHint, 5);
  assert.equal(entry.nonce, 24);
  entry.hashes.push(id("orphan"));
  await loaded.exports.saveEntry(reader.provider, entry);
  state.available = true;
  await recoverTransactions(reader, account);
  const [resolved] = await history();
  assert.equal(resolved.status, "confirmed");
  assert.equal(resolved.hashes.at(-1), transactionHash);
  assert.equal(state.sends, 1);
});

test("lost send response can be recovered after intervening unrelated nonces", async () => {
  const { state, submit, history, reader } = harness();
  state.outcome = "unknown";
  state.nonce = 7;
  await assert.rejects(submit(), /outcome unknown/);
  await recoverTransactions(reader, account);
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(state.sends, 1);
});

test("a retry of a mined creation verifies the original launch without signing again", async () => {
  const { state, launch } = nativeLaunch();
  state.available = false;
  await assert.rejects(launch(), PendingLaunch);
  state.available = true;
  const result = await launch();
  assert.equal(result.evidence?.vault, nativeVault);
  assert.equal(state.sends, 1);
});

test("deployment scope retries timeouts but rejects deterministic failures immediately", async () => {
  for (const timeout of [true, false]) {
    const { reader, submit, state } = harness();
    const getBlock = reader.provider.getBlock.bind(reader.provider);
    let failures = 0;
    reader.provider.getBlock = async (tag, prefetch) => {
      if (tag === 5 && (!timeout || !failures)) {
        failures++;
        throw Object.assign(new Error("scope read failed"), { code: timeout ? "TIMEOUT" : "BAD_DATA" });
      }
      return getBlock(tag, prefetch);
    };
    if (timeout) await submit();
    else await assert.rejects(submit(), /scope read failed/);
    assert.equal(failures, 1);
    assert.equal(state.sends, timeout ? 1 : 0);
  }
});

test("an unrelated pending creation never becomes a status retry or a success for the next review", async () => {
  const { state, launch, submit, review, history } = nativeLaunch();
  state.available = false;
  await assert.rejects(launch(), PendingLaunch);
  const next: typeof review = { ...review, review: id("next review"), launch: { vault: token, share: account } };
  await assert.rejects(submit(next), (error: unknown) =>
    error instanceof Error && !(error instanceof PendingLaunch) && /unresolved/.test(error.message));
  state.available = true;
  await assert.rejects(submit(next), /Previous transaction confirmed/);
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(state.sends, 1);
  state.outcome = "rejected";
  await assert.rejects(submit(next), /wallet rejected/);
  assert.equal(state.sends, 2);
});

test("the creation lock covers pre-sign funding and a failed preparation makes no reservation", async () => {
  const { reader, review, signer, state, history, launch } = nativeLaunch();
  const attempt = trackedOutcome(reader, review, signer, () => {}, undefined, undefined, undefined, async () => {
    await assert.rejects(launch(), /another tab/);
    throw new Error("Expired review");
  });
  await assert.rejects(attempt, /Expired review/);
  assert.equal(state.sends, 0);
  assert.deepEqual(await history(), []);
  await launch();
  assert.equal(state.sends, 1);
  const [entry] = await history();
  assert.equal(validEntry({ ...entry, intentId: "invalid" }), false);
});
