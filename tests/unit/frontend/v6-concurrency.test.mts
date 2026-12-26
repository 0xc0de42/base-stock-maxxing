import assert from "node:assert/strict";
import test from "node:test";
import { id, type AbstractProvider, type Signer } from "ethers";
import { journalScope, readEntries, type Reader, type ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import { trackedOutcome } from "../../../frontend/src/fusion/live/recovery.ts";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const block = { number: 10, timestamp: 100, hash: id("block") };
const deposit: ReviewedStep = {
  account, block, expiresAt: 200, review: id("deposit"), step: "deposit", call: { to: vault, data: "0x01", value: 0n },
  strategy: { kind: "deposit", target: vault, maxUsdc: 100n, weights: [4000, 6000, 0, 0, 0], gross: 90n,
    shares: 1n, childTotal: 0n, assetsHash: id("assets"), feesHash: id("fees"), quoteBlock: block },
};
const approval: ReviewedStep = { ...deposit, step: "approval", call: { to: token, data: "0x02", value: 0n } };

async function fixture() {
  const provider = testDouble<AbstractProvider>({
    getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => block, getTransactionCount: async () => 0,
  });
  const reader: Reader = { provider, manifest: {
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 6, routePolicyVersion: 1,
    deploymentBlock: block.number, settlementToken: token, preview: vault, routeConfigHash: id("routes"),
    contracts: { factory: vault, implementation: vault, executor: vault },
  } };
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
  return { provider, track, submit, prompts: () => prompts, history: () => readEntries(provider, scope) };
}

test("V6 locks the wallet across steps and destinations before reading the pending nonce", async () => {
  const { provider, submit, prompts, history } = await fixture();
  provider.getTransactionCount = async () => {
    provider.getTransactionCount = async () => 0;
    await assert.rejects(submit(approval), /another tab/);
    return 0;
  };
  await assert.rejects(submit(deposit), /^Error: Wallet submission outcome unknown/);
  assert.equal(prompts(), 1);
  assert.deepEqual((await history()).map(row => row.step), ["deposit"]);
});

test("V6 rechecks the journal when an approval response is lost during deposit preparation", async () => {
  const { submit, prompts, history } = await fixture();
  await assert.rejects(submit(deposit, async () => {
    await assert.rejects(submit(approval), /outcome unknown/);
  }), /already submitted or unresolved/);
  assert.equal(prompts(), 1);
  assert.deepEqual((await history()).map(row => row.step), ["approval"]);
});

test("V6 signs no deposit while the receipt of the saved approval is refused", async () => {
  const { provider, track, prompts, history } = await fixture();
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
