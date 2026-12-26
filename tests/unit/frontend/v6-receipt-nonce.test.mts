import assert from "node:assert/strict";
import test from "node:test";
import { Interface, id, keccak256, toBeHex } from "ethers";
import { journalScope, readEntries, saveEntry, type Entry } from "../../../frontend/src/fusion/live/journal.ts";
import { recoverTransactions } from "../../../frontend/src/fusion/live/recovery.ts";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { testDouble } from "../../helpers/test-double.cts";
import { vaultFixture } from "../catalog/fixtures/vault.mts";

for (const version of [5, 6] as const)
test(`an immediately mined V${version} approval keeps its actual nonce to recover an identical replacement after a reorg`, async () => {
  const reader = vaultFixture(version);
  const { provider, manifest, head, state } = reader;
  const account = toBeHex(200, 20), target = manifest.settlementToken, spender = manifest.contracts.factory;
  const token = new Interface(["function approve(address,uint256)",
    "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
  const maxUsdc = 5_000_000n, data = token.encodeFunctionData("approve", [spender, maxUsdc]);
  const logs = [{ address: target, ...token.encodeEventLog("Approval", [account, spender, maxUsdc]) }];
  const block = { number: head - 1, hash: toBeHex(head - 1, 32), timestamp: 100 };
  const scope = await trackedValue(await journalScope(reader, account));
  const entry: Entry = {
    id: id("approval"), scope, account, review: id("review"), step: "approval", block, expiresAt: 200,
    started: 100, active: id("active"), status: "pending", hashes: [id("original")], nonceHint: 5,
    target, value: 0n, dataHash: keccak256(data),
    terms: { kind: "create", target: spender, maxUsdc, ...(version === 6 && { weights: [4000, 1000, 5000, 0, 0] }),
      gross: 4_900_000n, shares: 1n, childTotal: 0n, assetsHash: id("assets"), feesHash: id("fees"), quoteBlock: block },
  };
  await saveEntry(provider, entry, "claim");
  let tx = { hash: id("original"), nonce: 0, from: account, to: target, value: 0n, data,
    chainId: 31337n, blockHash: state.headHash, blockNumber: head };
  provider.getTransaction = async hash => hash === tx.hash ? testDouble(tx) : null;
  provider.getTransactionReceipt = async hash => hash === tx.hash ? testDouble({
    hash, from: account, to: target, blockHash: tx.blockHash, blockNumber: head, status: 1, logs,
  }) : null;
  const preview = state.code;
  state.code = "0x00";
  await recoverTransactions(reader, account);
  assert.equal((await readEntries(provider, scope))[0].status, "pending", "nothing is confirmed on an unverified deployment");
  state.code = preview;
  await recoverTransactions(reader, account);
  const [confirmed] = await readEntries(provider, scope);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.nonce, 0);

  state.headHash = id("replacement block");
  tx = { ...tx, hash: id("replacement"), blockHash: state.headHash };
  provider.getBlockNumber = async () => head;
  provider.getTransactionCount = async (_, tag) => tag === "latest" || tag === head ? 1 : 0;
  const getBlock = provider.getBlock.bind(provider);
  provider.getBlock = async (tag, full) => full && tag === head
    ? testDouble({ number: head, hash: state.headHash, prefetchedTransactions: [tx] }) : getBlock(tag);
  await recoverTransactions(reader, account);
  const [recovered] = await readEntries(provider, scope);
  assert.equal(recovered.status, "confirmed");
  assert.equal(recovered.mined?.hash, state.headHash);
  assert.deepEqual(recovered.hashes, [id("original"), id("replacement")]);
});
