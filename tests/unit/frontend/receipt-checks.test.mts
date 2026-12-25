import assert from "node:assert/strict";
import test from "node:test";
import { Interface, id, keccak256, type AbstractProvider, type TransactionReceipt } from "ethers";
import type { Entry, Reader } from "../../../frontend/src/fusion/live/journal.ts";
import { verifyOutcome } from "../../../frontend/src/fusion/live/receiptChecks.ts";
import { receiptError } from "../../../frontend/src/fusion/live/receiptFailure.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const erc = new Interface(["function approve(address,uint256)", "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
const data = erc.encodeFunctionData("approve", [factory, 50n]);
const mined = { number: 102, hash: id("mined"), timestamp: 1004 };
const approval = (amount: bigint) => ({ address: token, ...erc.encodeEventLog("Approval", [account, factory, amount]) });

/** A mined approval of 50 units. Each case changes one thing about it. */
function minedApproval() {
  const tx = { hash: id("tx"), nonce: 5, chainId: 31337n, from: account, to: token, value: 0n, data,
    blockNumber: mined.number, blockHash: mined.hash };
  const provider = testDouble<AbstractProvider>({
    getTransaction: async () => tx, getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => mined,
  });
  const reader: Reader = { provider, manifest: {
    schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 5,
    settlementToken: token, contracts: { factory, executor: factory, implementation: factory },
  } };
  const entry: Entry = {
    id: id("approval"), scope: id("scope"), account, review: id("review"), step: "approval", expiresAt: 1150,
    block: { number: 100, hash: id("reviewed"), timestamp: 1000 }, started: 100, active: id("active"),
    status: "pending", hashes: [tx.hash], target: token, value: 0n, dataHash: keccak256(data),
  };
  const receipt = { ...tx, status: 1, logs: [approval(50n)] };
  const verify = () => verifyOutcome(reader, entry, testDouble<TransactionReceipt>(receipt));
  return { tx, reader, entry, receipt, verify };
}

test("a receipt that matches the review confirms the step and records its nonce", async () => {
  const { entry, verify } = minedApproval();
  assert.deepEqual(await verify(), { kind: "ok", value: { status: "confirmed", block: mined, evidence: undefined } });
  assert.equal(entry.nonce, 5);
});

test("each refused receipt answers with a stable code and the visitor's message, and records no nonce", async () => {
  type Case = ReturnType<typeof minedApproval>;
  const cases: [code: string, message: string, change: (mined: Case) => void][] = [
    ["WAITING_FOR_EVIDENCE", "Waiting for matching transaction and receipt evidence.", c => { c.tx.blockHash = id("other block"); }],
    ["WAITING_FOR_EVIDENCE", "Waiting for the canonical transaction block.",
      c => { c.reader.provider.getBlock = async () => testDouble({ ...mined, hash: id("reorg") }); }],
    ["CALL_MISMATCH", "The mined call differs from the reviewed transaction.", c => { c.entry.dataHash = id("other call"); }],
    ["EVENT_MISSING", "Receipt is missing a unique Approval event.", c => { c.receipt.logs = []; }],
    ["DELIVERY_MISMATCH", "Transaction mined, but its receipt does not verify the reviewed delivery.",
      c => { c.receipt.logs = [approval(49n)]; }],
    ["REVIEW_MISMATCH", "Missing reviewed launch identity.", c => { c.entry.step = "create"; }],
  ];
  for (const [code, message, change] of cases) {
    const approved = minedApproval();
    change(approved);
    assert.deepEqual(await approved.verify(), { kind: "error", error: { code, message } });
    assert.equal(approved.entry.nonce, undefined);
  }
});

test("a failed read during a receipt check rejects with its own error, so that the caller can retry it", async () => {
  const { reader, verify } = minedApproval();
  const timeout = Object.assign(new Error("RPC timed out"), { code: "TIMEOUT" });
  reader.provider.getTransaction = async () => { throw timeout; };
  await assert.rejects(verify(), (error: unknown) => error === timeout);
});

test("a refusal that is thrown keeps its message, and only an incomplete receipt carries its code", () => {
  const refused = receiptError({ code: "DELIVERY_MISMATCH", message: "Refused." });
  assert.equal(refused.message, "Refused.");
  assert.equal("code" in refused, false);
  const incomplete = receiptError({ code: "INCOMPLETE_RECEIPT", message: "Incomplete." });
  assert.equal(incomplete.message, "Incomplete.");
  assert.equal("code" in incomplete && incomplete.code, "INCOMPLETE_RECEIPT");
});
