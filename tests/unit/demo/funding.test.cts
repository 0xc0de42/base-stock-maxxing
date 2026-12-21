import { checkSeedFunds } from "../../../scripts/demo/seed-client";
import { testDouble } from "../../helpers/test-double.cts";
("use strict");
import test = require("node:test");
import assert = require("node:assert/strict");
import { accounts, additionalSeedWallets, additionalWalletsFor } from "../../../scripts/demo/accounts.cts";
import {
  canFundFirstPurchase,
  fundAdditionalWallets,
  additionalStableDeficit,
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

test("fresh user wallets receive up to one million each of USDC and USDT and keep any excess", () => {
  const target = 1_000_000_000_000n;
  assert.equal(additionalSeedWallets.length, 4);
  assert.equal(new Set(additionalSeedWallets.map(wallet => wallet.address)).size, 4);
  for (const wallet of additionalSeedWallets) {
    assert.equal(wallet.usdc, "1000000");
    assert.equal(wallet.usdt, "1000000");
    assert.equal(wallet.eth, "100");
    assert.equal(wallet.weth, "10");
  }
  for (const token of ["USDC", "USDT"] as const) {
    const amount = token === "USDC" ? additionalSeedWallets[0].usdc : additionalSeedWallets[0].usdt;
    const deficit = (balance: bigint) => additionalStableDeficit(balance, amount, token);
    assert.equal(deficit(0n), target);
    assert.equal(deficit(10_000_000_000n), 990_000_000_000n);
    assert.equal(deficit(target - 1n), 1n);
    assert.equal(deficit(target), 0n);
    assert.equal(deficit(target + 1n), 0n);
  }
});

test("seed wallets must cover the entire outstanding budget with gas and no pending nonce", () => {
  assert.equal(checkSeedFunds(480_000_000n, 480_000_000n, 1n, 0, 0).kind, "ok");
  assert.deepEqual(checkSeedFunds(480_000_000n, 479_999_999n, 1n, 0, 0), { kind: "error", error: "INSUFFICIENT_USDC" });
  assert.deepEqual(checkSeedFunds(1n, 1n, 0n, 0, 0), { kind: "error", error: "NO_GAS" });
  assert.deepEqual(checkSeedFunds(1n, 1n, 1n, 3, 4), { kind: "error", error: "PENDING_NONCE" });
});

test("personal wallet funding requires explicit DEV before any RPC or balance change", async () => {
  let reads = 0;
  const provider = testDouble<Parameters<typeof fundAdditionalWallets>[0]>({
    getNetwork: async () => { reads++; return { chainId: 8453n }; },
  });
  for (const ENV of ["STAGING", "PROD", "PREVIEW", "dev", "DEV ", undefined]) {
    assert.deepEqual(additionalWalletsFor({ ENV }), []);
    await fundAdditionalWallets(provider, { ENV });
  }
  assert.equal(reads, 0, "Non-DEV allocation must not even query a provider");
  assert.deepEqual(additionalWalletsFor({ ENV: "DEV" }), additionalSeedWallets);
  await assert.rejects(fundAdditionalWallets(provider, { ENV: "DEV" }), assert.AssertionError);
  assert.equal(reads, 1, "DEV still enforces the local fork chain before funding");
});
