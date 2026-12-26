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
const walletChanged = {
  kind: "error",
  error: { code: "WALLET_CHANGED", message: "Wallet account or network changed. Select Buy again." },
};
const unverified = {
  kind: "error",
  error: {
    code: "DELIVERY_MISMATCH",
    message: "Deposit mined, but the receipt does not verify the signed shares and backing purchase.",
  },
};
test("index Quick Buy verifies signed shares, cap, backing, holder and refund", () => {
  assert.deepEqual(
    indexDepositFill(q, testDouble<TransactionReceipt>(receipt)),
    ok({
      hash: "0x123",
      blockNumber: 42,
      received: 97n,
      decimals: 18,
      spent: 99000000n,
      refund: 1000000n,
      issuance: true,
    }),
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
    assert.deepEqual(
      indexDepositFill(q, testDouble<TransactionReceipt>({ ...receipt, ...patch })),
      unverified,
    );
  const larger = indexDepositFill(
    q,
    testDouble<TransactionReceipt>({
      ...receipt,
      logs: [event(a, 97n, 99000000n, 124n)],
    }),
  );
  assert.equal(larger.kind, "ok");
  assert.equal(larger.value.received, 97n);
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
    execute: async ({ q: quote }: { q: unknown }) => {
      assert.equal(quote, q);
      executions++;
      return receipt;
    },
  };
  const result = await runIndexQuickBuy({
    client: testDouble<
      import("../../../frontend/src/fusion/index/client.ts").IndexClient
    >(client),
    input: { account: a, token: v, amount: "100", slippage: "1" },
    signer: async () => ok(testDouble<Signer>({})),
    report: (p) => progress.push(p),
    isCurrent: () => true, }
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
  assert.deepEqual(
    await runIndexQuickBuy({
      client: testDouble<
        import("../../../frontend/src/fusion/index/client.ts").IndexClient
      >(client),
      input: { account: a, token: v, amount: "100", slippage: "1" },
      signer: async () => assert.fail("Quick Buy must not request a signer"),
      report: () => {},
      isCurrent: () => active, }
    ),
    walletChanged,
  );
  assert.equal(executions, 1);
});
test("a quick buy whose wallet already changed asks for no quote and no signer", async () => {
  const progress: QuickBuyProgress[] = [];
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => assert.fail("Quick Buy must stop before quoting"),
    execute: async () => assert.fail("Nothing may be signed"),
  });
  assert.deepEqual(await runIndexQuickBuy({ client, input: { account: a, token: v, amount: "100", slippage: "1" },
    signer: async () => assert.fail("Quick Buy must not request a signer"), report: (p) => progress.push(p), isCurrent: () => false }), walletChanged);
  assert.deepEqual(progress, []);
});
/** Buys with a wallet that signs, and mines `logs`. */
const buyMined = async (logs: unknown[]) => {
  const progress: QuickBuyProgress[] = [];
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => q,
    execute: async () => ({ ...receipt, logs }),
  });
  const result = await runIndexQuickBuy({ client, input: { account: a, token: v, amount: "100", slippage: "1" },
    signer: async () => ok(testDouble<Signer>({})), report: (p) => progress.push(p), isCurrent: () => true });
  return { result, progress };
};
test("unverified index deposit is never reported as successful", async () => {
  const { result, progress } = await buyMined([]);
  assert.deepEqual(result, unverified);
  assert.equal(progress.at(-1)!.stage, "failed");
  assert.equal(
    progress.some((p) => p.transactionStatus === "confirmed"),
    false,
  );
});
test("a deposit event that can't be decoded is a failed purchase with the decoder's text", async () => {
  const { result, progress } = await buyMined([{ ...event(), data: "0x" }]);
  assert.equal(result.kind, "error");
  assert(typeof result.error === "object" && result.error.code === "UNREADABLE_RECEIPT");
  assert.equal(result.error.message, "data out-of-bounds");
  assert(result.error.cause instanceof Error);
  assert.deepEqual(progress.map(({ stage, hash }) => [stage, hash]), [["validating", undefined], ["failed", "0x123"]]);
});

test("a quick buy that the wallet refuses answers with its failure and signs nothing", async () => {
  const progress: QuickBuyProgress[] = [];
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => q,
    execute: async () => assert.fail("Nothing may be signed"),
  });
  const failure = { code: "ACCOUNT_CHANGED" as const, message: "Wallet account changed. Refresh and prepare again." };
  assert.deepEqual(await runIndexQuickBuy({ client, input: { account: a, token: v, amount: "100", slippage: "1" },
    signer: async () => err(failure), report: (p) => progress.push(p), isCurrent: () => true }), { kind: "error", error: failure });
  assert.deepEqual(progress.map(({ stage }) => stage), ["validating"]);
});

test("fee vaults require an explicit review before a wallet prompt", async () => {
  const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
    manifest: { executionVersion: 5 },
    prepareDeposit: async () => assert.fail("Quick Buy must stop before quoting"),
  });
  assert.deepEqual(await runIndexQuickBuy({ client, input: { account: a, token: v, amount: "100", slippage: "1" },
    signer: async () => assert.fail("Quick Buy must not request a signer"), report: () => {}, isCurrent: () => true }), { kind: "error", error: "REVIEW_REQUIRED" });
});

for (const version of [5, 6] as const)
test(`V${version} review binds fees, owning deployment, wallet and exact quote before requesting a signer`, async () => {
  const valid: IndexQuote = { ...q, fees: { gross: q.estimatedUsdc, total: 10n, protocol: 2n, creator: 5n, accumulation: 3n,
    ...(version === 6 && { strategy: { weights: [4000, 6000, 0, 0, 0], avantis: 0n } }) } };
  let current = true, prompts = 0, reviews = 0, executions = 0;
  const buy = (quote: IndexQuote, decision: "confirm" | "cancel" | "change") => {
    const client = testDouble<import("../../../frontend/src/fusion/index/client.ts").IndexClient>({
      manifest: { executionVersion: version, chainId: 31337, contracts: { factory: v } },
      prepareDeposit: async () => quote,
      execute: async ({ q: signed }: { q: IndexQuote }) => {
        assert.equal(signed, valid);
        executions++;
        return receipt;
      },
    });
    return runIndexQuickBuy({ client, input: { account: a, token: v, amount: "100", slippage: "1" },
      signer: async () => { prompts++; return ok(testDouble<Signer>({})); }, report: () => {}, isCurrent: () => current,
      review: async shown => {
        assert.equal(shown, valid);
        reviews++;
        if (decision === "change") current = false;
        return decision === "cancel" ? "cancel" : "confirm";
      } });
  };
  for (const invalid of [q, { ...valid, binding: { ...q.binding, chainId: 1 } },
    { ...valid, binding: { ...q.binding, factory: a } }, { ...valid, fees: { ...present(valid.fees), total: 11n } },
    // A nested basket always pays child fees, so a quote without them is incomplete.
    { ...valid, rows: [{ ...q.rows[0], route: { kind: "index", address: v } }] }] satisfies IndexQuote[]) {
    assert.deepEqual(await buy(invalid, "confirm"), { kind: "error", error: "INVALID_TERMS" });
  }
  assert.equal(reviews, 0);
  assert.deepEqual(await buy(valid, "cancel"), { kind: "error", error: "CANCELLED" });
  assert.deepEqual(await buy(valid, "change"), walletChanged);
  assert.equal(prompts, 0);
  current = true;
  assert.equal((await buy(valid, "confirm")).kind, "ok");
  assert.equal(prompts, 1);
  assert.equal(executions, 1);
});
