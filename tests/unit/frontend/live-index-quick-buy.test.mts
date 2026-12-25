import { err, ok } from "@fusion/catalog-contracts";
import { present } from "../../../scripts/lib/values.cts";
import type { IndexQuote } from "../../../frontend/src/fusion/index/types.ts";
import type { Signer, TransactionReceipt } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { Interface } from "ethers";
import type { QuickBuyProgress } from "../../../frontend/src/fusion/live/types.ts";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/quickBuy"; export * from "./src/fusion/index/abi";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["ethers"],
});
const loaded = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/quickBuy.ts") &
      typeof import("../../../frontend/src/fusion/index/abi.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  loaded,
  loaded.exports,
);
const { runIndexQuickBuy, indexDepositFill, INDEX_VAULT_ABI } = loaded.exports,
  abi = new Interface(INDEX_VAULT_ABI);
const a = "0x1111111111111111111111111111111111111111",
  v = "0x2222222222222222222222222222222222222222";
const q: IndexQuote = {
  fingerprint: "fixture",
  estimatedUsdc: 99000000n,
  kind: "deposit",
  binding: {
    account: a,
    chainId: 31337,
    factory: v,
    deadline: 12345n,
    block: { number: 42, hash: "0x123", timestamp: 0 },
  },
  to: v,
  shares: 97n,
  maxUsdc: 100000000n,
  rows: [
    {
      amount: 123n,
      token: { address: a, name: "Fixture", symbol: "TEST", decimals: 18 },
      route: { kind: "v4", pools: [] },
    },
  ],
  data: abi.encodeFunctionData("depositQuote", [97n, 100000000n, 12345n]),
};
const event = (holder = a, shares = 97n, spent = 99000000n, amount = 123n) => ({
  address: v,
  ...abi.encodeEventLog(present(abi.getEvent("Deposited")), [
    holder,
    shares,
    spent,
    [amount],
  ]),
});
const receipt = {
  status: 1,
  to: v,
  from: a,
  hash: "0x123",
  blockNumber: 42,
  logs: [event()],
};
test("index Quick Buy verifies signed shares, cap, backing, holder and refund", () => {
  assert.deepEqual(
    indexDepositFill(q, testDouble<TransactionReceipt>(receipt)),
    {
      hash: "0x123",
      blockNumber: 42,
      received: 97n,
      decimals: 18,
      spent: 99000000n,
      refund: 1000000n,
      issuance: true,
    },
  );
  for (const patch of [
    { from: v },
    { to: a },
    { status: 0 },
    { logs: [] },
    { logs: [event(), event()] },
    { logs: [event(v)] },
    { logs: [event(a, 96n)] },
    { logs: [event(a, 97n, 100000001n)] },
    { logs: [event(a, 97n, 99000000n, 122n)] },
    { logs: [{ ...event(), address: a }] },
  ])
    assert.throws(
      () =>
        indexDepositFill(
          q,
          testDouble<TransactionReceipt>({ ...receipt, ...patch }),
        ),
      /receipt/,
    );
  assert.equal(
    indexDepositFill(
      q,
      testDouble<TransactionReceipt>({
        ...receipt,
        logs: [event(a, 97n, 99000000n, 124n)],
      }),
    ).received,
    97n,
  );
});
test("row adapter preserves the preset, exact quote and session checks", async () => {
  let executions = 0;
  const progress: QuickBuyProgress[] = [];
  const client = {
    manifest: { executionVersion: 2 },
    prepareDeposit: async (...args: unknown[]) => {
      assert.deepEqual(args, [a, v, "100", "1"]);
      return q;
    },
    execute: async (quote: unknown) => {
      assert.equal(quote, q);
      executions++;
      return receipt;
    },
  };
  const result = await runIndexQuickBuy(
    testDouble<
      import("../../../frontend/src/fusion/index/client.ts").IndexClient
    >(client),
    { account: a, token: v, amount: "100", slippage: "1" },
    async () => ok(testDouble<Signer>({})),
    (p) => progress.push(p),
    () => true,
  );
  assert.equal(result.kind, "ok");
  assert.equal(result.value.refund, 1000000n);
  assert.equal(executions, 1);
  assert.equal(progress.at(-1)!.transactionStatus, "confirmed");
  let active = true;
  client.prepareDeposit = async () => {
    active = false;
    return q;
  };
  await assert.rejects(
    runIndexQuickBuy(
      testDouble<
        import("../../../frontend/src/fusion/index/client.ts").IndexClient
      >(client),
      { account: a, token: v, amount: "100", slippage: "1" },
      async () => ok(testDouble<Signer>({})),
      () => {},
      () => active,
    ),
    /Wallet/,
  );
  assert.equal(executions, 1);
});
test("unverified index deposit is never reported as successful", async () => {
  const progress: QuickBuyProgress[] = [];
  const client = {
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => q,
    execute: async () => ({ ...receipt, logs: [] }),
  };
  await assert.rejects(
    runIndexQuickBuy(
      testDouble<
        import("../../../frontend/src/fusion/index/client.ts").IndexClient
      >(client),
      { account: a, token: v, amount: "100", slippage: "1" },
      async () => ok(testDouble<Signer>({})),
      (p) => progress.push(p),
      () => true,
    ),
    /receipt/,
  );
  assert.equal(progress.at(-1)!.stage, "failed");
  assert.equal(
    progress.some((p) => p.transactionStatus === "confirmed"),
    false,
  );
});

test("a quick buy that the wallet refuses answers with its failure and signs nothing", async () => {
  const progress: QuickBuyProgress[] = [];
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => q,
    execute: async () => assert.fail("Nothing may be signed"),
  });
  const failure = { code: "ACCOUNT_CHANGED" as const, message: "Wallet account changed. Refresh and prepare again." };
  assert.deepEqual(await runIndexQuickBuy(client, { account: a, token: v, amount: "100", slippage: "1" },
    async () => err(failure), (p) => progress.push(p), () => true), { kind: "error", error: failure });
  assert.deepEqual(progress.map(({ stage }) => stage), ["validating"]);
});

test("fee vaults require an explicit review before a wallet prompt", async () => {
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 5 },
    prepareDeposit: async () => assert.fail("Quick Buy must stop before quoting"),
  });
  assert.deepEqual(await runIndexQuickBuy(client, { account: a, token: v, amount: "100", slippage: "1" },
    async () => assert.fail("Quick Buy must not request a signer"), () => {}, () => true), { kind: "error", error: "REVIEW_REQUIRED" });
});

test("V6 review binds fees, owning deployment, wallet and exact quote before requesting a signer", async () => {
  const valid: IndexQuote = { ...q, fees: { gross: q.estimatedUsdc, total: 10n, protocol: 2n, creator: 5n, accumulation: 3n,
    strategy: { weights: [4000, 6000, 0, 0, 0], avantis: 0n } } };
  let current = true, prompts = 0, reviews = 0, executions = 0;
  const buy = (quote: IndexQuote, decision: "confirm" | "cancel" | "change") => {
    const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
      manifest: { executionVersion: 6, chainId: 31337, contracts: { factory: v } },
      prepareDeposit: async () => quote,
      execute: async (signed: IndexQuote) => {
        assert.equal(signed, valid);
        executions++;
        return receipt;
      },
    });
    return runIndexQuickBuy(client, { account: a, token: v, amount: "100", slippage: "1" },
      async () => { prompts++; return ok(testDouble<Signer>({})); }, () => {}, () => current,
      async shown => {
        assert.equal(shown, valid);
        reviews++;
        if (decision === "change") current = false;
        return decision === "cancel" ? "cancel" : "confirm";
      });
  };
  for (const invalid of [q, { ...valid, binding: { ...q.binding, chainId: 1 } },
    { ...valid, binding: { ...q.binding, factory: a } }, { ...valid, fees: { ...present(valid.fees), total: 11n } }] satisfies IndexQuote[]) {
    assert.deepEqual(await buy(invalid, "confirm"), { kind: "error", error: "INVALID_TERMS" });
  }
  assert.equal(reviews, 0);
  assert.deepEqual(await buy(valid, "cancel"), { kind: "error", error: "CANCELLED" });
  await assert.rejects(buy(valid, "change"), /Wallet/);
  assert.equal(prompts, 0);
  current = true;
  assert.equal((await buy(valid, "confirm")).kind, "ok");
  assert.equal(prompts, 1);
  assert.equal(executions, 1);
});
