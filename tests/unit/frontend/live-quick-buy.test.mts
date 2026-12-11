import { fixtureValue } from "../../helpers/fixtures.cts";
import type { BlockRef } from "../../../frontend/src/fusion/live/types.ts";
import { testDouble } from "../../helpers/test-double.cts";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import {
  BigNumberish,
  BytesLike,
  Interface,
  getAddress,
  id,
  toBeHex,
} from "ethers";
import { QuickBuyProgress } from "../../helpers/live-library.cts";

const bundled = await build({
  entryPoints: [
    new URL("../../../frontend/src/fusion/live/quickBuy.ts", import.meta.url)
      .pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  plugins: [
    {
      name: "quote-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/quickBuyRoutes$/ }, () => ({
          namespace: "fixture",
          path: "route",
        }));
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            "export const resolveQuickBuyRoute = (provider, ...args) => provider.quote(...args);",
        }));
      },
    },
  ],
});
const module = {
  exports: {} as typeof import("../../../frontend/src/fusion/live/quickBuy.ts"),
};
Function(
  "require",
  "module",
  "exports",
  bundled.outputFiles[0].text,
)(createRequire(import.meta.url), module, module.exports);
const { runQuickBuy } = module.exports;

const address = (number: BigNumberish) => getAddress(toBeHex(number, 20));
const [usdc, target, router, account] = [1, 2, 3, 4].map(address);
const erc = new Interface([
  "event Approval(address indexed owner,address indexed spender,uint256 amount)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
]);
const swap = new Interface([
  "function buy(address,uint256,uint256,uint256) returns(uint256)",
  "event QuickBuy(address indexed buyer,address indexed token,uint256 amountIn,uint256 received)",
]);
const collection = new Interface(["function claimRevenue()"]);
const issuance = new Interface([
  "function depositQuote(uint256,uint256,uint256) returns(uint256)",
  "event DepositedQuote(address indexed holder,uint256 shares,uint256 spent)",
]);
interface FixtureOptions {
  allowance?: bigint;
  quoteCooldowns?: number;
  requoted?: bigint;
  spent?: bigint;
  balance?: bigint;
  holder?: string;
  received?: bigint;
  replacement?: string;
  wrongWalletFork?: boolean;
  walletCooldown?: boolean;
  submissionError?: boolean;
  issuance?: boolean;
  settlement?: boolean;
  changeAfterApproval?: boolean;
  reorgAfterApproval?: boolean;
  revert?: boolean;
  settlementRevert?: boolean;
  changeAfterSettlement?: boolean;
  revenueReappeared?: boolean;
}
function fixture(options: FixtureOptions = {}) {
  let height = 10,
    approvalReorged = false,
    current = true,
    allowance = options.allowance ?? 0n,
    collected = !options.settlement;
  type WrittenTransaction = {
    chainId: unknown;
    from: unknown;
    to: string;
    data: string;
    value?: bigint;
  };
  const writes: WrittenTransaction[] = [],
    progress: QuickBuyProgress[] = [],
    quotes: number[] = [];
  const manifest = { chainId: 31337, settlementToken: usdc, contracts: { factory: router }, venue: "clanker" };
  const params = { token: target, account, amountIn: 25n, slippageBps: 100 };
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getTransactionCount: async () => writes.length,
    getTransaction: async (hash: string) => {
      const tx = writes.at(-1);
      const replacement = hash === id("replacement") ? options.replacement : undefined;
      return { ...tx, hash, chainId: 31337n, blockNumber: height, blockHash: id(String(height)), nonce: writes.length - 1,
        ...(replacement === "cancelled" && { to: account, data: "0x" }),
        ...(replacement === "replaced" && { data: "0x1234" }) };
    },
    getBlock: async (number: string | number) => {
      if (number === "latest") number = height;
      return {
        number,
        hash: id(approvalReorged && number === 11 ? "approval reorg" : String(number)),
        timestamp: 1000 + Number(number),
      };
    },
    estimateGas: async () => 100_000n,
    quote: async (
      _manifest: unknown,
      token: string,
      recipient: string,
      input: bigint,
      block: BlockRef,
    ) => {
      assert.equal(token, target);
      assert.equal(recipient, account);
      assert.equal(input, 25n);
      assert(collected, "Quote only after portfolio fee collection");
      if (options.revenueReappeared) throw new Error("DispatchRequired");
      quotes.push(block.number);
      if (quotes.length <= (options.quoteCooldowns ?? 0)) {
        height++;
        throw {
          shortMessage: "could not coalesce error",
          error: {
            message:
              "RPC endpoint returned too many errors, retrying in 0 minutes.",
          },
        };
      }
      return {
        kind: options.issuance ? "issuance" : "swap",
        expectedOut: quotes.length === 1 ? 1000n : (options.requoted ?? 1000n),
        spender: router,
        decimals: 6,
        label: "Fixture pool",
        buildTransaction: (minimum: bigint, deadline: bigint) => ({
          to: router,
          value: 0n,
          data: options.issuance
            ? issuance.encodeFunctionData("depositQuote", [
                minimum,
                input,
                deadline,
              ])
            : swap.encodeFunctionData("buy", [token, input, minimum, deadline]),
        }),
      };
    },
    call: async (tx: { to: string; data: string }) => {
      if (tx.data === collection.encodeFunctionData("claimRevenue"))
        return "0x";
      if (tx.to === router)
        return options.issuance
          ? issuance.encodeFunctionResult("depositQuote", [
              options.spent ?? 23n,
            ])
          : swap.encodeFunctionResult("buy", [1020n]);
      const method = erc.parseTransaction(tx)!.name;
      const result = fixtureValue(
        { allowance, balanceOf: options.balance ?? 100n, approve: true },
        method,
      );
      return erc.encodeFunctionResult(method, [result]);
    },
  };
  let walletReads = 0;
  const signer = {
    getAddress: async () => account,
    provider: options.walletCooldown
      ? {
          getNetwork: provider.getNetwork,
          getBlock: async (number: string | number) => {
            if (++walletReads === 1)
              throw new Error(
                "RPC endpoint returned too many errors, retrying in 0 minutes.",
              );
            return provider.getBlock(number);
          },
        }
      : options.wrongWalletFork
        ? { getBlock: async () => ({ hash: id("other fork") }) }
        : provider,
    sendTransaction: async (tx: WrittenTransaction) => {
      assert.equal(tx.chainId, 31337);
      assert.equal(tx.from, account);
      const approving = tx.to === usdc,
        settling = tx.data === collection.encodeFunctionData("claimRevenue");
      const hash = id("tx" + writes.length);
      writes.push(tx);
      if (options.submissionError)
        throw new Error(
          "RPC endpoint returned too many errors, retrying in 0 minutes.",
        );
      return {
        provider,
        hash,
        nonce: writes.length - 1,
        wait: async () => {
          if (settling) {
            if (!options.settlementRevert) collected = true;
            if (options.changeAfterSettlement) current = false;
          }
          if (approving) {
            const [spender, amount] = erc.decodeFunctionData(
              "approve",
              tx.data,
            );
            assert.equal(spender, router);
            assert.equal(amount, params.amountIn);
            allowance = amount;
            if (options.changeAfterApproval) current = false;
          }
          const logs =
            approving ? [{ address: usdc, ...erc.encodeEventLog("Approval", [account, router, params.amountIn]) }] : settling
              ? []
              : [
                  {
                    address: router,
                    ...(options.issuance
                      ? issuance.encodeEventLog("DepositedQuote", [
                          options.holder ?? account,
                          options.received ??
                            issuance.decodeFunctionData(
                              "depositQuote",
                              tx.data,
                            )[0],
                          options.spent ?? 23n,
                        ])
                      : swap.encodeEventLog("QuickBuy", [
                          account,
                          target,
                          params.amountIn,
                          options.received ?? 1020n,
                        ])),
                  },
                ];
          const receipt = {
            hash,
            status: 1,
            from: account,
            to: tx.to,
            blockNumber: ++height,
            blockHash: id(String(height)),
            logs,
          };
          if (settling && options.settlementRevert)
            throw {
              code: "CALL_EXCEPTION",
              receipt: { ...receipt, status: 0 },
            };
          if (!approving && !settling && options.replacement) {
            throw {
              code: "TRANSACTION_REPLACED",
              cancelled: options.replacement !== "repriced",
              reason: options.replacement,
              receipt: { ...receipt, hash: id("replacement"), ...(options.replacement === "cancelled" && { to: account }) },
            };
          }
          if (!approving && options.revert)
            throw {
              code: "CALL_EXCEPTION",
              receipt: { ...receipt, status: 0 },
            };
          return receipt;
        },
      };
    },
  };
  const backend = {
    provider,
    manifest,
    signerForAccount: async () => signer,
    ...(options.settlement && {
      nativeIssuanceSettlement: async () => ({
        to: router,
        data: collection.encodeFunctionData("claimRevenue"),
        value: 0n,
      }),
    }),
  };
  return {
    writes,
    quotes,
    progress,
    run: () =>
      runQuickBuy(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(backend),
        params,
        (p) => {
          progress.push(p);
          if (options.reorgAfterApproval && p.kind === "approval" && p.stage === "success") approvalReorged = true;
        },
        () => current,
      ),
  };
}

test("approves the exact spend once, requotes and keeps the original slippage floor", async () => {
  const f = fixture({ allowance: 3n, requoted: 995n });
  const result = await f.run();
  assert.equal(result.received, 1020n);
  assert.equal(result.decimals, 6);
  assert.deepEqual(f.quotes, [10, 11]);
  assert.deepEqual(
    Array.from(swap.decodeFunctionData("buy", f.writes[1].data)),
    [target, 25n, 990n, 1131n],
  );
  assert.deepEqual(
    f.progress.filter((p) => p.hash).map((p) => [p.kind, p.stage, p.hash]),
    [
      ["approval", "approval_confirming", id("tx0")],
      ["approval", "success", id("tx0")],
      ["swap", "confirming", id("tx1")],
      ["swap", "success", id("tx1")],
    ],
  );
});

test("a changed wallet context or excessive price move after approval stops the swap", async () => {
  for (const [opts, message] of [
    [{ changeAfterApproval: true }, /wallet or deployment changed/],
    [{ requoted: 980n }, /slippage limit/],
  ] as const) {
    const f = fixture(opts);
    await assert.rejects(f.run(), message);
    assert.equal(f.writes.length, 1);
  }
});

test("an approval reorg after confirmation prevents the funded Quick Buy", async () => {
  const f = fixture({ reorgAfterApproval: true });
  await assert.rejects(f.run(), /Approval block changed/);
  assert.equal(f.writes.length, 1);
});

test("sufficient allowance skips approval and concurrent clicks cannot submit another buy", async () => {
  const f = fixture({ allowance: 90n });
  const first = f.run();
  await assert.rejects(f.run(), /already in progress/);
  await first;
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].to, router);
});

test("receipt output must reach the wallet minimum", async () => {
  const f = fixture({ allowance: 90n, received: 1n });
  await assert.rejects(f.run(), /does not verify/);
  assert.equal(f.progress.at(-1)!.stage, "failed");
});

test("records both hashes of a repriced buy and verifies the replacement fill", async () => {
  const f = fixture({ allowance: 25n, replacement: "repriced" });
  const result = await f.run();
  assert.equal(result.hash, id("replacement"));
  const replaced = f.progress.find((p) => p.stage === "replaced");
  assert.equal(replaced!.replacedHash, id("tx0"));
  assert.equal(replaced!.hash, result.hash);
  assert.equal(f.progress.at(-1)!.received, 1020n);
});

test("cancelled, different-call replaced, and reverted swaps never report a fill", async () => {
  for (const [option, status, message] of [
    [{ replacement: "cancelled" }, "cancelled", /cancelled/],
    [{ replacement: "replaced" }, "replaced", /different call/],
    [{ revert: true }, "reverted", () => true],
  ] as const) {
    const f = fixture({ allowance: 25n, ...option });
    await assert.rejects(f.run(), message);
    assert.equal(f.progress.at(-1)!.transactionStatus, status);
    assert.equal(
      f.progress.some((p) => p.received !== undefined),
      false,
    );
  }
});

test("a wallet on a different fork with the same chain ID never receives a signing request", async () => {
  const f = fixture({ wrongWalletFork: true });
  await assert.rejects(f.run(), /Wallet fork mismatch at block 10/);
  assert.equal(f.writes.length, 0);
});

test("a quote RPC refusal releases Quick Buy for a manual retry", async () => {
  const f = fixture({ allowance: 25n, quoteCooldowns: 1 });
  await assert.rejects(f.run(), /Quote RPC is temporarily unavailable/);
  assert.deepEqual(f.quotes, [10]);
  assert.equal(f.writes.length, 0);
  await f.run();
  assert.equal(f.writes.length, 1);
});

test("a wallet block-read refusal returns immediately before signing", async () => {
  const f = fixture({ allowance: 25n, walletCooldown: true });
  await assert.rejects(f.run(), /Wallet RPC is temporarily unavailable/);
  assert.equal(f.writes.length, 0);
  await f.run();
  assert.equal(f.writes.length, 1);
});

test("a cooldown returned by transaction submission never resubmits", async () => {
  const f = fixture({ allowance: 25n, submissionError: true });
  await assert.rejects(f.run(), /too many errors/);
  assert.equal(f.writes.length, 1);
  assert(!f.progress.some((p) => p.message?.includes("cooling down")));
});

test("vault issuance signs exact minimum shares and maximum spend, confirms refunds, and supports repeat buys", async () => {
  const f = fixture({ issuance: true });
  const result = await f.run();
  assert.equal(result.issuance, true);
  assert.equal(result.received, 990n);
  assert.equal(result.spent, 23n);
  assert.equal(result.refund, 2n);
  assert.deepEqual(
    Array.from(issuance.decodeFunctionData("depositQuote", f.writes[1].data)),
    [990n, 25n, 1131n],
  );
  await f.run();
  assert.equal(
    f.writes.length,
    3,
    "repeat issuance reuses remaining allowance in this fixture",
  );
});

test("vault issuance rejects overspend simulation, wrong recipient and incorrect share delivery", async () => {
  for (const options of [
    { spent: 26n },
    { holder: target },
    { received: 989n },
    { received: 991n },
  ]) {
    const f = fixture({ issuance: true, allowance: 90n, ...options });
    await assert.rejects(f.run(), /simulation|does not verify/);
  }
});

test("collects pending portfolio fees once before quoting and keeps the signed deposit budget", async () => {
  const f = fixture({ issuance: true, settlement: true });
  const result = await f.run();
  assert.equal(f.writes.length, 3);
  assert.equal(f.writes[0].data, collection.encodeFunctionData("claimRevenue"));
  assert.equal(f.writes[0].value, 0n);
  assert.deepEqual(f.quotes, [11, 12]);
  const [shares, maximum] = issuance.decodeFunctionData(
    "depositQuote",
    f.writes[2].data,
  );
  assert.equal(shares, 990n);
  assert.equal(maximum, 25n);
  assert.equal(result.spent, 23n);
  assert.equal(result.refund, 2n);
  assert(
    f.progress.some(
      (p) =>
        p.kind === "settlement" &&
        /network gas.*does not spend your USDC/.test(p.message || ""),
    ),
  );
  assert(
    f.progress.some(
      (p) => p.kind === "settlement" && p.transactionStatus === "confirmed",
    ),
  );
});

test("a reverted collection or changed wallet stops before issuance or allowance", async () => {
  for (const options of [
    { settlementRevert: true },
    { changeAfterSettlement: true },
  ]) {
    const f = fixture({ issuance: true, settlement: true, ...options });
    await assert.rejects(f.run());
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.quotes, []);
  }
});

test("collection requires the full buyer budget and does not loop when new fees arrive", async () => {
  const poor = fixture({ issuance: true, settlement: true, balance: 24n });
  await assert.rejects(poor.run(), /Insufficient USDC/);
  assert.equal(poor.writes.length, 0);
  const raced = fixture({
    issuance: true,
    settlement: true,
    revenueReappeared: true,
  });
  await assert.rejects(raced.run(), /DispatchRequired/);
  assert.equal(raced.writes.length, 1);
});
