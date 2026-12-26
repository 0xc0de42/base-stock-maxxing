import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { ZeroAddress, id, Interface, type AbstractProvider, type Signer } from "ethers";
import type { Reader, ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import type { LaunchEvidence, LaunchEvent } from "../../../frontend/src/fusion/live/launchReceipt.ts";
import type { Tracked } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { openVerifiedLaunch } from "../../../frontend/src/fusion/create/openVerifiedLaunch.ts";
import { testDouble } from "../../helpers/test-double.cts";

const compiled = buildSync({
  stdin: { resolveDir: new URL("../../../frontend/src/fusion/live/", import.meta.url).pathname,
    contents: ["recovery", "stepFailure", "journal", "launchReceipt", "units"].map(name => 'export * from "./' + name + '";').join("\n") },
  platform: "node", bundle: true, format: "cjs", write: false, external: ["ethers"],
});
const loaded = { exports: {} as typeof import("../../../frontend/src/fusion/live/recovery.ts") &
  typeof import("../../../frontend/src/fusion/live/stepFailure.ts") &
  typeof import("../../../frontend/src/fusion/live/journal.ts") &
  typeof import("../../../frontend/src/fusion/live/launchReceipt.ts") & typeof import("../../../frontend/src/fusion/live/units.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
const { trackedTransaction, trackedOutcome, trackedValue, retryLaunch, PendingLaunch, readEntries, journalScope, recoverTransactions,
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
  const history = async () => readEntries(provider, await trackedValue(await journalScope(reader, account)));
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
  const track = (step = review) => trackedTransaction({ reader, intent: step, signer, progress: () => {} });
  // `submit` and `launch` report a refused step by throwing, as the index client does.
  return { reader, state, history, signer, review, track, submit: async (step = review) => trackedValue(await track(step)),
    launch: async () => trackedValue(await trackedOutcome({ reader, intent: review, signer, progress: () => {} })) };
}

/** The refusal without its operation, for comparison with a code and a message. */
function refusal(tracked: Tracked<unknown>) {
  if (tracked.kind === "ok") return "not refused";
  const { code, message } = tracked.error;
  return { code, message };
}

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

const transfers = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);

test("an in-kind redemption confirms only with collateral, without a USDC payout, for the reviewed shares", async () => {
  const vault = new Interface(INDEX_VAULT_ABI);
  for (const [shares, payout, amounts, valid] of [
    [9n, 0n, [20n], true], [9n, 1n, [20n], false], [9n, 0n, [], false], [8n, 0n, [20n], false],
  ] as const) {
    const step: ReviewedStep = { ...approve, step: "redeemInKind", call: { to: share, value: 0n,
      data: vault.encodeFunctionData("redeemInKind", [9n, 1150n]) } };
    const { submit, history } = harness(step, [{ address: share, ...vault.encodeEventLog("Redeemed", [account, shares, payout, [...amounts]]) }]);
    if (valid) await submit();
    else await assert.rejects(submit(), /does not verify the reviewed delivery/);
    const [entry] = await history();
    assert.equal(entry.status, valid ? "confirmed" : "pending");
    assert.deepEqual(entry.hashes, [transactionHash]);
    assert.equal(validEntry(entry), true);
  }
});

/** A creation of one portfolio with a single asset, bought for `spent` USDC of a 50 USDC maximum. */
function depositLaunch({ minted = 45n * 10n ** 12n, spent = 45n } = {}) {
  const registry = new Interface(INDEX_FACTORY_ABI), vault = new Interface(INDEX_VAULT_ABI);
  const route = [0, [], [], []];
  const shares = 45n * 10n ** 12n;
  const data = registry.encodeFunctionData("createPortfolio", [["Portfolio", "P", "ipfs://P", id("salt"),
    [token], [45n], [route], 50n, 1150n]]);
  const logs = [{ address: share, ...transfers.encodeEventLog("Transfer", [ZeroAddress, account, minted]) },
    { address: factory, ...registry.encodeEventLog("PortfolioCreated", [account, share, share, shares, spent]) },
    { address: share, ...vault.encodeEventLog("Deposited", [account, shares, spent, [45n]]) }];
  const fixture = harness({ ...approve, step: "create", launch: { vault: share, share },
    call: { to: factory, value: 0n, data } }, logs);
  const reads = { registrations: 0, unavailable: false };
  const replies = new Map<string, unknown>([["predictVault", share], ["isVault", true], ["vaultOf", share], ["creator", account],
    ["factory", factory], ["executor", factory], ["settlementToken", token], ["constituents", [token]], ["executionRoute", route]]);
  fixture.reader.provider.call = async tx => {
    assert.equal(tx.blockTag, mined.number);
    const abi = tx.to === factory ? registry : vault;
    const parsed = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(parsed);
    if (parsed.name === "isVault") {
      reads.registrations++;
      if (reads.unavailable) throw new Error("Registration read unavailable.");
    }
    return abi.encodeFunctionResult(parsed.name, [replies.get(parsed.name)]);
  };
  return { ...fixture, reads };
}

test("a launch publishes its verified evidence once and rejects a wrong share delivery or an overspend", async () => {
  const events: LaunchEvent[] = [];
  const unsubscribe = subscribeLaunchEvidence(e => events.push(e));
  try {
    for (const invalid of [depositLaunch({ minted: 1n }), depositLaunch({ spent: 51n })]) {
      await assert.rejects(invalid.launch(), /Tracking continues/);
      assert.equal((await invalid.history())[0].status, "pending");
      assert.equal(events.length, 0);
    }
    const { reader, launch, reads, state } = depositLaunch();
    reader.provider.getTransactionReceipt = async () => { throw new Error("Unexpected duplicate receipt read."); };
    const { evidence } = await launch();
    assert.ok(evidence);
    assert.equal(evidence.share, share);
    assert.equal(evidence.vault, share);
    assert.equal(evidence.block.hash, mined.hash);
    assert.deepEqual(events, [{ state: "verified", evidence }]);
    assert.equal(reads.registrations, 1);
    assert.equal(state.sends, 1);
  } finally { unsubscribe(); }
});

test("a delayed launch is retried read-only against the original wallet and fork, even after background recovery", async () => {
  for (const automatic of [false, true]) {
    const { reader, state, history, launch, reads } = depositLaunch();
    reads.unavailable = true;
    const pending: unknown = await launch().catch((error: unknown) => error);
    assert.ok(pending instanceof PendingLaunch);
    assert.equal((await history())[0].status, "pending");
    const elsewhere = { code: "WALLET_CHANGED", message: "Return to the wallet and deployment used for this launch." };
    assert.deepEqual(refusal(await retryLaunch(reader, share, pending)), elsewhere);
    state.deployment = id("different fork");
    assert.deepEqual(refusal(await retryLaunch(reader, account, pending)), elsewhere);
    state.deployment = id("factory");
    reads.unavailable = false;
    if (automatic) {
      await recoverTransactions(reader, account);
      reads.unavailable = true;
    }
    const evidence = await trackedValue(await retryLaunch(reader, account, pending));
    assert.equal(evidence.share, share);
    assert.equal((await history())[0].status, "confirmed");
    assert.equal(reads.registrations, 2);
    assert.equal(state.sends, 1);
  }
});

test("a verified share opens before a stalled refresh, and a stale wallet or factory result is ignored", () => {
  const evidence: LaunchEvidence = { issuanceModel: "deposit", account, chainId: 31337, factory, share, hash: transactionHash,
    block: mined, vault: share };
  const calls: string[] = [];
  const host: Parameters<typeof openVerifiedLaunch>[0] = {
    wallet: { address: account, isConnected: true, isWrongNetwork: false },
    indexClient: testDouble({ manifest: { chainId: 31337, contracts: { factory } } }),
    open: destination => calls.push(destination),
    refresh: () => { calls.push("refresh"); return new Promise<void>(() => {}); },
  };
  assert.equal(openVerifiedLaunch(host, { ...evidence, account: token }), false);
  assert.equal(openVerifiedLaunch(host, { ...evidence, factory: token }), false);
  assert.equal(openVerifiedLaunch(host, { ...evidence, chainId: 8453 }), false);
  assert.equal(openVerifiedLaunch(host, evidence), true);
  assert.deepEqual(calls, [share, "refresh"]);
});

test("a launch's evidence names the registered vault and canonical block, and a reorg invalidates it", async () => {
  const { state, launch, history, reader } = depositLaunch();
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
});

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

test("a sent step without a canonical receipt is never signed again, and the wallet's own count is only a detail", async () => {
  const { reader, state, signer, submit, track, history } = harness();
  state.nonce = 24;
  state.available = false;
  await assert.rejects(submit(), /Tracking continues/);
  const { provider } = reader;
  const count: { read: () => Promise<number> } = { read: async () => 9 };
  Object.assign(signer, { provider: testDouble<AbstractProvider>({
    getNetwork: () => provider.getNetwork(), getBlock: (tag: number) => provider.getBlock(tag),
    getTransaction: (hash: string) => provider.getTransaction(hash), getTransactionCount: () => count.read(),
  }) });
  const unresolved = (gap: string) => ({ code: "UNRESOLVED", message:
    `This step was submitted or is still unresolved. Account ${account}, step approval. Saved transaction ${transactionHash}.` +
    `${gap} Check wallet activity before preparing another operation.` });
  assert.deepEqual(refusal(await track()), unresolved(" Queued nonce 24, next pending nonce 5. Wallet reports 9."));
  count.read = async () => { throw new Error("wallet offline"); };
  assert.deepEqual(refusal(await track()), unresolved(" Queued nonce 24, next pending nonce 5."));

  // The RPC has a receipt, but its block is no longer the one at that height.
  state.available = true;
  state.canonical = id("another block");
  assert.deepEqual(refusal(await track()), unresolved(""));
  assert.equal((await history())[0].status, "pending");
  state.canonical = mined.hash;
  assert.equal((await submit()).hash, transactionHash);
  assert.equal((await history())[0].status, "confirmed");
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
  const { state, launch } = depositLaunch();
  state.available = false;
  await assert.rejects(launch(), PendingLaunch);
  state.available = true;
  const result = await launch();
  assert.equal(result.evidence?.vault, share);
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

/** The RPC stops returning the deployment block after `good` reads of it. */
function loseDeployment({ provider }: Reader, good: number) {
  const read = provider.getBlock;
  let reads = 0;
  provider.getBlock = async (tag, prefetch) => tag === 5 && reads++ >= good ? null : read(tag, prefetch);
  return { reads: () => reads, restore: () => { provider.getBlock = read; } };
}

test("a deployment block that can't be verified stops every step with its reason, and a sent step stays tracked", async () => {
  const unverified = { code: "DEPLOYMENT_UNVERIFIED", message: "The RPC cannot verify this deployment block yet." };
  // Before anything else, and as the last check before the wallet is asked.
  for (const good of [0, 1]) {
    const { reader, state, track, history } = harness();
    const deployment = loseDeployment(reader, good);
    assert.deepEqual(refusal(await track()), unverified);
    assert.equal(deployment.reads(), good + 1, "A refusal is not read again");
    deployment.restore();
    assert.equal(state.sends, 0);
    assert.deepEqual(await history(), []);
  }

  // The start, the last check and the wallet's own look at the history can read it. The confirmation can't.
  const { reader, state, launch, history } = depositLaunch();
  const confirming = loseDeployment(reader, 3);
  const pending: unknown = await launch().catch((error: unknown) => error);
  assert.ok(pending instanceof PendingLaunch);
  assert.equal(pending.message, `${unverified.message} Tracking continues. Check ${transactionHash} before retrying.`);
  assert.deepEqual(refusal(await retryLaunch(reader, account, pending)), unverified);
  assert.deepEqual(refusal(await recoverTransactions(reader, account)), unverified);
  confirming.restore();
  assert.equal((await history())[0].status, "pending");
  assert.deepEqual(await recoverTransactions(reader, account), { kind: "ok", value: undefined });
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(state.sends, 1);
});

test("an unrelated pending creation never becomes a status retry or a success for the next review", async () => {
  const { state, launch, submit, review, history } = depositLaunch();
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

test("a refused receipt keeps its message, leaves the step unresolved and never leads to another signature", async () => {
  const wrongAmount = [{ address: token, ...erc.encodeEventLog("Approval", [account, factory, 49n]) }];
  for (const [logs, reason] of [
    [wrongAmount, "Transaction mined, but its receipt does not verify the reviewed delivery."],
    [[], "Receipt is missing a unique Approval event."],
  ] as const) {
    const { state, submit, history } = harness(approve, [...logs]);
    await assert.rejects(submit(), { message: `${reason} Tracking continues. Check ${transactionHash} before retrying.` });
    await assert.rejects(submit(), { message: reason });
    await assert.rejects(submit({ ...approve, review: id("fresh review") }), { message: reason });
    assert.equal(state.sends, 1);
    assert.equal((await history())[0].status, "pending");
  }

  const { reader, state, launch, history } = depositLaunch({ minted: 1n });
  const pending: unknown = await launch().catch((error: unknown) => error);
  assert.ok(pending instanceof PendingLaunch);
  const retried = await retryLaunch(reader, account, pending);
  assert(retried.kind === "error");
  assert.equal(retried.error.message, "Index launch funding mismatch.");
  assert.equal(state.sends, 1);
  assert.equal((await history())[0].status, "pending");
});

test("a step refused before the wallet is asked names its reason and leaves nothing reserved", async () => {
  const changed = { code: "REVIEW_OUTDATED",
    message: "The wallet, deployment or review block changed, or this review expired. Review again." };
  const { state, track, history } = harness();
  state.account = share;
  assert.deepEqual(refusal(await track()), changed);
  state.account = account;
  assert.deepEqual(refusal(await track({ ...approve, expiresAt: mined.timestamp })), changed);
  assert.equal(state.sends, 0);
  assert.deepEqual(await history(), []);
});

test("a sent step that can't be confirmed says so, and only a launch can be checked again", async () => {
  const pending = `Tracking continues. Check ${transactionHash} before retrying.`;
  const approval = harness();
  approval.state.available = false;
  const unconfirmed = await approval.track();
  assert.deepEqual(unconfirmed, { kind: "error", error: { code: "UNCONFIRMED", message: `offline ${pending}` } });
  const again = await approval.track();
  assert(again.kind === "error");
  assert.equal(again.error.code, "UNRESOLVED");
  assert.equal(approval.state.sends, 1);

  const creation = depositLaunch();
  creation.state.available = false;
  const launched = await creation.track();
  assert(launched.kind === "error");
  assert.equal(launched.error.code, "UNCONFIRMED");
  assert.equal(launched.error.launch?.id, (await creation.history())[0].id);
});

test("a lost response and an invalid hash both leave the outcome unknown and are never sent again", async () => {
  const unknown = "Wallet submission outcome unknown. Check wallet activity before retrying. ";
  const lost = harness();
  lost.state.outcome = "unknown";
  lost.state.available = false;
  assert.deepEqual(refusal(await lost.track()), { code: "OUTCOME_UNKNOWN", message: unknown + "lost response" });

  const invalid = harness();
  invalid.state.available = false;
  let sends = 0;
  invalid.signer.sendTransaction = async () => { sends++; return testDouble({ hash: "0x12", nonce: 5 }); };
  assert.deepEqual(refusal(await invalid.track()),
    { code: "OUTCOME_UNKNOWN", message: unknown + "The wallet returned an invalid transaction hash." });
  for (const { track, history } of [lost, invalid]) {
    const blocked = await track();
    assert(blocked.kind === "error");
    assert.equal(blocked.error.code, "UNRESOLVED");
    assert.equal((await history())[0].status, "unknown");
  }
  assert.deepEqual([lost.state.sends, sends], [1, 1]);
});

test("the creation lock covers pre-sign funding and a failed preparation makes no reservation", async () => {
  const { reader, review, signer, state, history, launch } = depositLaunch();
  const attempt = trackedOutcome({ reader, intent: review, signer, progress: () => {}, checkCurrent: undefined, gasLimit: undefined, beforeSign: undefined, prepare: async () => {
    await assert.rejects(launch(), { message: "This step is unresolved in another tab." });
    throw new Error("Expired review");
  } });
  await assert.rejects(attempt, /Expired review/);
  assert.equal(state.sends, 0);
  assert.deepEqual(await history(), []);
  await launch();
  assert.equal(state.sends, 1);
  const [entry] = await history();
  assert.equal(validEntry({ ...entry, intentId: "invalid" }), false);
});
