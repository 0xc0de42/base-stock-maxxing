import assert from "node:assert/strict";
import test from "node:test";
import { Interface, id, keccak256, type AbstractProvider, type Signer } from "ethers";
import { journalScope, readEntries, saveEntry, type Entry, type Reader, type ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import { trackedOutcome } from "../../../frontend/src/fusion/live/recovery.ts";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const block = { number: 10, timestamp: 100, hash: id("block") };
const versions = [5, 6] as const;

async function fixture(version: 5 | 6) {
  const provider = testDouble<AbstractProvider>({
    getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => block, getTransactionCount: async () => 0,
  });
  const reader: Reader = { provider, manifest: {
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", routePolicyVersion: 1,
    ...(version === 6 ? { executionVersion: 6, routeConfigHash: id("routes") } : { executionVersion: 5 }),
    deploymentBlock: block.number, settlementToken: token, preview: vault,
    contracts: { factory: vault, implementation: vault, executor: vault },
  } };
  const deposit: ReviewedStep = {
    account, block, expiresAt: 200, review: id("deposit"), step: "deposit", call: { to: vault, data: "0x01", value: 0n },
    terms: { kind: "deposit", target: vault, maxUsdc: 100n, ...(version === 6 && { weights: [4000, 6000, 0, 0, 0] }), gross: 90n,
      shares: 1n, childTotal: 0n, assetsHash: id("assets"), feesHash: id("fees"), quoteBlock: block },
  };
  const approval: ReviewedStep = { ...deposit, step: "approval", call: { to: token, data: "0x02", value: 0n } };
  const scope = await trackedValue(await journalScope(reader, account));
  let prompts = 0;
  const signer = testDouble<Signer>({
    provider, getAddress: async () => account, sendTransaction: async () => { prompts++; throw new Error("lost response"); },
  });
  const track = (step: ReviewedStep, duringPreparation?: () => Promise<void>) =>
    trackedOutcome({ reader, intent: step, signer, progress: () => {}, checkCurrent: undefined, gasLimit: undefined, beforeSign: undefined, prepare: async () => {
      await duringPreparation?.();
      return { block, gasLimit: 100_000n, beforeSign: async () => {} };
    } });
  // Reports a refused step by throwing, as the index client does.
  const submit = async (...args: Parameters<typeof track>) => trackedValue(await track(...args));
  return { provider, scope, deposit, approval, track, submit, prompts: () => prompts, history: () => readEntries(provider, scope) };
}

for (const version of versions)
test(`V${version} locks the wallet across steps and destinations before reading the pending nonce`, async () => {
  const { provider, deposit, approval, submit, prompts, history } = await fixture(version);
  provider.getTransactionCount = async () => {
    provider.getTransactionCount = async () => 0;
    await assert.rejects(submit(approval), /another tab/);
    return 0;
  };
  await assert.rejects(submit(deposit), /^Error: Wallet submission outcome unknown/);
  assert.equal(prompts(), 1);
  assert.deepEqual((await history()).map(row => row.step), ["deposit"]);
});

for (const version of versions)
test(`V${version} rechecks the journal when an approval response is lost during deposit preparation`, async () => {
  const { deposit, approval, submit, prompts, history } = await fixture(version);
  await assert.rejects(submit(deposit, async () => {
    await assert.rejects(submit(approval), /outcome unknown/);
  }), /already submitted or unresolved/);
  assert.equal(prompts(), 1);
  assert.deepEqual((await history()).map(row => row.step), ["approval"]);
});

for (const version of versions)
test(`V${version} signs nothing without reviewed terms`, async () => {
  const { deposit, submit, prompts, history } = await fixture(version);
  await assert.rejects(submit({ ...deposit, terms: undefined }), /Missing strategy review/);
  assert.ok(deposit.terms);
  const weights = version === 6 ? undefined : [4000, 6000, 0, 0, 0] as const;
  await assert.rejects(submit({ ...deposit, terms: { ...deposit.terms, weights } }), /Missing strategy review/);
  assert.equal(prompts(), 0);
  assert.deepEqual(await history(), []);
});

test("a V5 record saved without reviewed terms blocks the next step until its receipt is found, and never after that", async () => {
  const { provider, scope, deposit, submit, prompts, history } = await fixture(5);
  const erc = new Interface(["function approve(address,uint256)",
    "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
  const data = erc.encodeFunctionData("approve", [vault, 50n]), hash = id("old approval");
  const old: Entry = { id: id("old"), scope, account, review: id("old review"), step: "approval", block, expiresAt: 200, started: 100,
    active: id("old step"), status: "pending", hashes: [hash], nonce: 0, target: token, value: 0n, dataHash: keccak256(data) };
  await saveEntry(provider, old, "claim");
  const tx = { hash, nonce: 0, from: account, to: token, value: 0n, data, chainId: 31337n, blockHash: block.hash, blockNumber: block.number };
  provider.getTransactionReceipt = async () => null;
  await assert.rejects(submit(deposit), /Check the previous wallet operation/);
  assert.equal((await history())[0].status, "pending");

  provider.getTransaction = async () => testDouble(tx);
  provider.getTransactionReceipt = async () => testDouble({ ...tx, status: 1,
    logs: [{ address: token, ...erc.encodeEventLog("Approval", [account, vault, 50n]) }] });
  // The receipt settles the old step. The review was made before that, so it isn't signed.
  await assert.rejects(submit(deposit), /prepare a fresh review/);
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(prompts(), 0);
  await assert.rejects(submit(deposit), /outcome unknown/);
  assert.equal(prompts(), 1);
});

test("V6 signs no deposit while the receipt of the saved approval is refused", async () => {
  const { provider, deposit, approval, track, prompts, history } = await fixture(6);
  const lost = await track(approval);
  assert(lost.kind === "error");
  assert.equal(lost.error.code, "OUTCOME_UNKNOWN");

  // The approval is mined, but the RPC does not return the transaction that its receipt belongs to.
  const mined = { hash: id("approval"), nonce: 0, from: account, to: token, value: 0n, data: approval.call.data };
  provider.getTransactionCount = async () => 1;
  provider.getBlockNumber = async () => block.number;
  provider.getBlock = async () => testDouble({ ...block, prefetchedTransactions: [mined] });
  provider.getTransactionReceipt = async hash =>
    testDouble({ hash, blockNumber: block.number, blockHash: block.hash });
  provider.getTransaction = async () => null;
  let prepared = false;
  const refused = await track(deposit, async () => { prepared = true; });
  assert.deepEqual(refused, { kind: "error", error: { code: "WAITING_FOR_EVIDENCE",
    message: "Waiting for matching transaction and receipt evidence." } });
  assert.equal(prepared, false);
  assert.equal(prompts(), 1);
  assert.deepEqual((await history()).map(row => [row.step, row.status]), [["approval", "unknown"]]);
});
