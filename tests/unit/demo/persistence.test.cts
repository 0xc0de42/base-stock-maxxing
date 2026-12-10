"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
import { verifyFunding } from "../../../scripts/demo/funding.cts";
import fixture from "../../fixtures/tooling/funding-v1.json";
type FundingFixture = typeof fixture;
type Receipt = FundingFixture["receipts"][number] & { status: number };
const fixtureFile = path.resolve(
  __dirname,
  "../../fixtures/tooling/funding-v1.json",
);
const read = (): FundingFixture =>
  JSON.parse(fs.readFileSync(fixtureFile, "utf8"));
function provider(report: FundingFixture) {
  const calls: string[] = [];
  return {
    calls,
    send: async (method: string) => {
      calls.push(method);
      assert.equal(
        method,
        "eth_accounts",
        "Verification must not mutate the chain",
      );
      return report.initial.map((wallet) => wallet.address);
    },
    getCode: async () => "0x",
    getTransactionReceipt: async (hash: string): Promise<Receipt | null> => {
      calls.push("receipt");
      const saved = report.receipts.find((receipt) => receipt.hash === hash);
      return saved ? { ...saved, status: 1 } : null;
    },
  };
}
test("version-one funding report remains readable and verifies without any write or refill", async () => {
  const report = read(),
    rpc = provider(report),
    before = JSON.stringify(report);
  await verifyFunding(rpc, report);
  assert.equal(rpc.calls.filter((call) => call === "receipt").length, 62);
  assert.equal(JSON.stringify(report), before);
  assert.equal(report.initial[0].balances.ETH, "1000.0");
  assert.equal(report.initial[0].balances.USDC, "1000000.0");
});
test("funding verification rejects unsupported reports, changed assets, accounts and initial allocations", async () => {
  const edits: ((report: FundingFixture) => void)[] = [
    (report: FundingFixture) => {
      report.version = 2;
    },
    (report: FundingFixture) => {
      report.assets.USDC.decimals = 18;
    },
    (report: FundingFixture) => {
      report.initial.pop();
    },
    (report) => {
      report.initial[1].address = report.initial[0].address;
    },
    (report: FundingFixture) => {
      report.initial[0].balances.USDC = "1000000.000001";
    },
    (report: FundingFixture) => {
      report.receipts.pop();
    },
  ];
  for (const edit of edits) {
    const canonical = read(),
      changed = read();
    edit(changed);
    const rpc = provider(canonical);
    await assert.rejects(verifyFunding(rpc, changed));
    assert.deepEqual(
      rpc.calls.filter((call) => call !== "receipt"),
      changed.version === 2 || changed.assets.USDC.decimals === 18
        ? []
        : ["eth_accounts"],
    );
  }
});
test("missing, reverted or changed funding receipts and delegated wallets refuse restart", async () => {
  for (const patch of [
    () => null,
    (receipt: Receipt) => ({ ...receipt, status: 0 }),
    (receipt: Receipt) => ({ ...receipt, blockHash: "0x" + "ff".repeat(32) }),
    (receipt: Receipt) => ({
      ...receipt,
      blockNumber: receipt.blockNumber + 1,
    }),
  ]) {
    const report = read(),
      rpc = provider(report),
      getReceipt = rpc.getTransactionReceipt;
    rpc.getTransactionReceipt = async (hash) =>
      patch((await getReceipt(hash))!);
    await assert.rejects(verifyFunding(rpc, report), /Funding receipt/);
  }
  const report = read(),
    rpc = provider(report);
  rpc.getCode = async () => "0xef0100" + "11".repeat(20);
  await assert.rejects(verifyFunding(rpc, report), /wallet code changed/);
});
