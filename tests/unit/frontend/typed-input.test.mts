import assert from "node:assert/strict";
import test from "node:test";
import { toBeHex, type JsonRpcProvider } from "ethers";
import { IndexClient, parseSlippage } from "../../../frontend/src/fusion/index/client.ts";
import { DEFAULT_VAULT_FEES, vaultFeeConfig } from "../../../frontend/src/fusion/index/feePolicy.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import type { IndexCreateInput, IndexDeployment, IndexMarket, IndexQuote } from "../../../frontend/src/fusion/index/types.ts";
import { VAULT_FIRST_PURCHASE, VAULT_FIRST_PURCHASE_RAW } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { checkQuickBuyTerms } from "../../../frontend/src/fusion/live/quickBuyTerms.ts";
import { asAddress, parseTokenAmount } from "../../../frontend/src/fusion/live/units.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = asAddress(toBeHex(1, 20)), vault = asAddress(toBeHex(2, 20)), asset = asAddress(toBeHex(3, 20));
const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
const notDecimal = "Enter a nonnegative decimal amount";
const slippageRange = "Slippage must be between 0.01% and 10%.";
const feeRange = "Fees must be 1–10% and accumulation must be 0–100%.";

test("a typed amount becomes raw units, or says why it was refused", () => {
  assert.deepEqual(parseTokenAmount(" 12.5 ", 6), { kind: "ok", value: 12_500_000n });
  assert.deepEqual(parseTokenAmount("0", 6), { kind: "ok", value: 0n });
  for (const text of ["", "-1", "1e2", "1.", ".5", "1,000", "0x10"])
    assert.deepEqual(parseTokenAmount(text, 6), refused("INVALID_AMOUNT", notDecimal), text);
  assert.deepEqual(parseTokenAmount("0.0000001", 6),
    refused("TOO_MANY_DECIMALS", "This token supports at most 6 decimal places"));
  assert.deepEqual(parseTokenAmount("1", 19), refused("UNSUPPORTED_DECIMALS", "Unsupported token decimals"));
  assert.deepEqual(parseTokenAmount(String(1n << 256n), 0),
    refused("AMOUNT_OUT_OF_RANGE", "amount must be a nonnegative raw-unit bigint"));
});

test("a quick buy needs a positive USDC amount and at most 20% slippage", () => {
  assert.deepEqual(checkQuickBuyTerms({ amount: "10", slippage: "20" }), { kind: "ok", value: undefined });
  for (const [amount, slippage, code, message] of [
    ["", "1", "INVALID_AMOUNT", notDecimal],
    ["0", "1", "AMOUNT_OUT_OF_RANGE", "USDC amount must be a positive raw-unit bigint"],
    ["10", "x", "INVALID_AMOUNT", notDecimal],
    ["10", "20.01", "SLIPPAGE_TOO_HIGH", "Slippage must be 20% or less."],
  ])
    assert.deepEqual(checkQuickBuyTerms({ amount, slippage }), refused(code, message));
});

test("vault fees are refused outside the contract's limits, and the fixed terms match their text", () => {
  const fees = { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40" };
  assert.deepEqual(vaultFeeConfig(fees),
    { kind: "ok", value: { depositRate: 2_000_000n, withdrawalRate: 3_000_000n, accumulationBps: 4_000n } });
  for (const change of [{ depositPercent: "0.99" }, { withdrawalPercent: "10.01" }, { accumulationPercent: "100.01" }])
    assert.deepEqual(vaultFeeConfig({ ...fees, ...change }), refused("FEES_OUT_OF_RANGE", feeRange));
  for (const field of ["depositPercent", "withdrawalPercent", "accumulationPercent"])
    assert.deepEqual(vaultFeeConfig({ ...fees, [field]: "two" }), refused("INVALID_AMOUNT", notDecimal), field);
  assert.deepEqual(vaultFeeConfig(), { kind: "ok", value: DEFAULT_VAULT_FEES });
  assert.deepEqual(parseTokenAmount(VAULT_FIRST_PURCHASE.budgetUsdc, 6), { kind: "ok", value: VAULT_FIRST_PURCHASE_RAW.budget });
  assert.deepEqual(parseSlippage(VAULT_FIRST_PURCHASE.slippagePercent), { kind: "ok", value: VAULT_FIRST_PURCHASE_RAW.slippageBps });
});

test("a refused input stops every quote with its message, before a call is prepared", async () => {
  const unused = async () => assert.fail("The chain must not be read for a refused input");
  const provider = testDouble<JsonRpcProvider>({ getBlock: unused, getNetwork: unused, call: unused });
  const client = new IndexClient({
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1,
    preview: toBeHex(4, 20), deploymentBlock: 1, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: toBeHex(5, 20), implementation: toBeHex(6, 20), executor: toBeHex(7, 20) },
  }, provider);
  const input: IndexCreateInput = {
    name: "Test", symbol: "TST", description: "", ...VAULT_FIRST_PURCHASE, picks: [{ address: asset, weight: "100" }],
  };
  const fees = { depositPercent: "11", withdrawalPercent: "2", accumulationPercent: "70" };
  const refusals: Array<[Partial<IndexCreateInput>, string]> = [
    [{ picks: [] }, "Choose one to ten basket assets."],
    [{ picks: [{ address: asset, weight: "99" }] }, "Positive basket weights must total 100%."],
    [{ picks: [{ address: "0x12", weight: "100" }] }, "invalid address"],
    [{ budgetUsdc: "five" }, notDecimal],
    [{ slippagePercent: "0" }, slippageRange],
    [{ fees }, feeRange],
  ];
  for (const [change, message] of refusals)
    await assert.rejects(client.prepareCreate(account, { ...input, ...change }), { message });

  client.market = async () => testDouble<IndexMarket>({
    closed: false, supply: 10n ** 18n, backingUsdc: 1_000_000n, userShares: 10n ** 18n,
    block: { number: 1, hash: toBeHex(1, 32), timestamp: 1 },
  });
  await assert.rejects(client.prepareDeposit(account, vault, "1e2", "1"), { message: notDecimal });
  await assert.rejects(client.prepareDeposit(account, vault, "5", "11"), { message: slippageRange });
  await assert.rejects(client.prepareRedeem(account, vault, "half", "1"), { message: notDecimal });
});

test("a launch that breaks a rule is refused with its exact message before the chain is read", async () => {
  const unused = async () => assert.fail("The chain must not be read for a refused launch");
  const provider = testDouble<JsonRpcProvider>({ getBlock: unused, getNetwork: unused, call: unused });
  const base = {
    schemaVersion: 1, chainId: 31337, deploymentBlock: 1, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: {
      factory: asAddress(toBeHex(5, 20)), implementation: asAddress(toBeHex(6, 20)), executor: asAddress(toBeHex(7, 20)),
    },
  } as const;
  const v2: IndexDeployment = { ...base, issuanceModel: "deposit", executionVersion: 2 };
  const v5: IndexDeployment = { ...base, issuanceModel: "clanker-vault", executionVersion: 5 };
  const input: IndexCreateInput = {
    name: "Test", symbol: "TST", description: "", ...VAULT_FIRST_PURCHASE, picks: [{ address: asset, weight: "100" }],
  };
  const nameRule = "Enter a name up to 50 characters and symbol up to 25 characters.";
  const metadataLimit = "Identity metadata is too long to store inline. Use a published image URL and shorten the description.";
  const firstPurchase = "Review the fixed first purchase before launching this vault.";
  const fees = { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "40" };
  const refusals: Array<[IndexDeployment, Partial<IndexCreateInput>, string, string?]> = [
    [v5, { name: " " }, nameRule],
    [v5, { name: "n".repeat(51) }, nameRule],
    [v5, { symbol: "" }, nameRule],
    [v5, { symbol: "s".repeat(26) }, nameRule],
    [v5, { metadataURI: "http://example.com/a.json" }, "Unsupported metadata URI."],
    [v5, { metadataURI: "ipfs://" + "a".repeat(2042) }, metadataLimit],
    [v5, { description: "d".repeat(2048) }, metadataLimit],
    [v5, { budgetUsdc: "6" }, firstPurchase],
    [v5, { slippagePercent: "2" }, firstPurchase],
    [v5, { fees: { ...fees, weights: [4_000, 6_000, 0, 0, 0] } },
      "The reviewed fee weights do not match this deployment.", "INVALID_VAULT_FEES"],
    [v2, { budgetUsdc: "0" }, "Enter a positive USDC backing budget."],
    // The first broken rule is the one that is shown.
    [v5, { name: "", picks: [], budgetUsdc: "6" }, nameRule],
    [v5, { picks: [], budgetUsdc: "6" }, "Choose one to ten basket assets."],
  ];
  for (const [manifest, change, message, code] of refusals)
    await assert.rejects(new IndexClient(manifest, provider).prepareCreate(account, { ...input, ...change }), (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error ? error.code : undefined], [message, code]);
      return true;
    });
});

test("a quick buy whose amount can't be read never asks for a signer", async () => {
  const quote = testDouble<IndexQuote>({ kind: "deposit", to: vault, binding: { account }, maxUsdc: 0n });
  const client = testDouble<IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => quote,
    execute: async () => assert.fail("Nothing may be signed"),
  });
  const result = await runIndexQuickBuy(client, { account, token: vault, amount: "1e2", slippage: "1" },
    async () => assert.fail("Quick Buy must not request a signer"), () => {}, () => true);
  assert.deepEqual(result, { kind: "error", error: "INVALID_TERMS" });
});
