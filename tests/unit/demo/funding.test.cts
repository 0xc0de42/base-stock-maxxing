import { testDouble } from "../../helpers/test-double.cts";
("use strict");
import test = require("node:test");
import assert = require("node:assert/strict");
import { accounts } from "../../../scripts/demo/accounts.cts";
import {
  canFundFirstPurchase,
  validateAccounts,
  verifyFunding,
} from "../../../scripts/demo/funding.cts";
test("first purchase requires the full USDC maximum and native gas even with WETH", () => {
  const ready = (USDC: string, ETH: string) =>
    canFundFirstPurchase({ balances: { USDC, ETH, WETH: "10" } });
  assert.equal(ready("4.999999", "100"), false);
  assert.equal(ready("10000", "0"), false);
  assert.equal(ready("5", "1"), true);
});
test("funding rejects an existing random-account demo or fewer than 20 wallets", async () => {
  const wallets = accounts().map((a) => a.address);
  for (const actual of [
    wallets.slice(0, 10),
    [...wallets].reverse(),
    ["0x75F3599f7ED686FE87C5E2e30C86d0578D2A7016", ...wallets.slice(1)],
  ]) {
    await assert.rejects(
      validateAccounts({
        send: async (method: unknown) => {
          assert.equal(method, "eth_accounts");
          return actual;
        },
      }),
      /public test accounts/,
    );
  }
  assert.equal(
    (await validateAccounts({ send: async () => wallets })).length,
    20,
  );
});
test("restart refuses missing funding record instead of silently allocating again", async () => {
  await assert.rejects(
    verifyFunding(
      testDouble<Parameters<typeof verifyFunding>[0]>({}),
      undefined,
    ),
    /Funding report missing/,
  );
});
test("account preparation clears forked delegation and refuses arbitrary contract code before any write", async () => {
  const { prepareAccounts } = require("../../../scripts/demo/funding.cts");
  const wallets = accounts().map((a) => a.address),
    codes = new Map(wallets.map((a) => [a, "0xef0100" + "12".repeat(20)]));
  const writes = [];
  const provider = {
    getCode: async (address: string) => {
      const code = codes.get(address);
      assert(code !== undefined);
      return code;
    },
    send: async (method: string, args: unknown[]) => {
      if (method === "eth_accounts") return wallets;
      assert.equal(method, "anvil_setCode");
      writes.push(args);
      assert(typeof args[0] === "string" && typeof args[1] === "string");
      codes.set(args[0], args[1]);
    },
  };
  codes.set(wallets[19], "0x60006000");
  await assert.rejects(prepareAccounts(provider), /Unexpected contract code/);
  assert.equal(writes.length, 0);
  codes.set(wallets[19], "0x");
  const original = await prepareAccounts(provider);
  assert.equal(original.length, 20);
  assert.equal(writes.length, 20);
  assert([...codes.values()].every((code) => code === "0x"));
});
