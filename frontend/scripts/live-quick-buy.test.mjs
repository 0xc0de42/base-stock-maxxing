import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Interface, getAddress, id, toBeHex } from "ethers";

const bundled = await build({
  entryPoints: [new URL("../src/fusion/live/quickBuy.ts", import.meta.url).pathname],
  bundle: true, platform: "node", format: "cjs", write: false,
  plugins: [{
    name: "quote-fixture",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/quickBuyRoutes$/ }, () => ({ namespace: "fixture", path: "route" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents:
        "export const resolveQuickBuyRoute = (provider, ...args) => provider.quote(...args);" }));
    },
  }],
});
const module = { exports: {} };
Function("module", "exports", bundled.outputFiles[0].text)(module, module.exports);
const { runQuickBuy } = module.exports;

const address = number => getAddress(toBeHex(number, 20));
const [usdc, target, router, account] = [1, 2, 3, 4].map(address);
const erc = new Interface([
  "function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
]);
const swap = new Interface(["function buy(address,uint256,uint256,uint256) returns(uint256)", "event QuickBuy(address indexed buyer,address indexed token,uint256 amountIn,uint256 received)"]);
function fixture(options = {}) {
  let height = 10, current = true, allowance = options.allowance ?? 0n;
  const writes = [], progress = [], quotes = [];
  const manifest = { chainId: 31337, settlementToken: usdc };
  const params = { token: target, account, amountIn: 25n, slippageBps: 100 };
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async number => {
      if (number === "latest") number = height;
      return { number, hash: id(String(number)), timestamp: 1000 + number };
    },
    estimateGas: async () => 100_000n,
    quote: async (_manifest, token, recipient, input, block) => {
      assert.equal(token, target);
      assert.equal(recipient, account);
      assert.equal(input, 25n);
      quotes.push(block.number);
      if (quotes.length <= (options.quoteCooldowns ?? 0)) {
        height++;
        throw { shortMessage: "could not coalesce error", error: { message: "RPC endpoint returned too many errors, retrying in 0 minutes." } };
      }
      return {
        expectedOut: quotes.length === 1 ? 1000n : options.requoted ?? 1000n,
        spender: router, decimals: 6, label: "Fixture pool",
        buildTransaction: (minimum, deadline) => ({
          to: router, value: 0n, data: swap.encodeFunctionData("buy", [token, input, minimum, deadline]),
        }),
      };
    },
    call: async tx => {
      if (tx.to === router) return swap.encodeFunctionResult("buy", [1020n]);
      const method = erc.parseTransaction(tx).name;
      const result = { allowance, balanceOf: 100n, approve: true }[method];
      return erc.encodeFunctionResult(method, [result]);
    },
  };
  let walletReads = 0;
  const signer = {
    provider: options.walletCooldown ? { getBlock: async number => {
      if (++walletReads === 1) throw new Error("RPC endpoint returned too many errors, retrying in 0 minutes.");
      return provider.getBlock(number);
    } } : options.wrongWalletFork ? { getBlock: async () => ({ hash: id("other fork") }) } : provider,
    sendTransaction: async tx => {
      assert.equal(tx.chainId, 31337);
      assert.equal(tx.from, account);
      const approving = tx.to === usdc;
      const hash = id("tx" + writes.length);
      writes.push(tx);
      if (options.submissionError) throw new Error("RPC endpoint returned too many errors, retrying in 0 minutes.");
      return {
        provider, hash,
        wait: async () => {
          if (approving) {
            const [spender, amount] = erc.decodeFunctionData("approve", tx.data);
            assert.equal(spender, router); assert.equal(amount, params.amountIn);
            allowance = amount;
            if (options.changeAfterApproval) current = false;
          }
          const logs = approving ? [] : [{
            address: router, ...swap.encodeEventLog("QuickBuy", [account, target, params.amountIn, options.received ?? 1020n]),
          }];
          const receipt = { hash, status: 1, from: account, to: tx.to, blockNumber: ++height, logs };
          if (!approving && options.replacement) {
            throw { code: "TRANSACTION_REPLACED", cancelled: options.replacement !== "repriced",
              reason: options.replacement, receipt: { ...receipt, hash: id("replacement") } };
          }
          if (!approving && options.revert) throw { code: "CALL_EXCEPTION", receipt: { ...receipt, status: 0 } };
          return receipt;
        },
      };
    },
  };
  const backend = { provider, manifest, signerForAccount: async () => signer };
  return { writes, quotes, progress, run: () => runQuickBuy(backend, params, p => progress.push(p), () => current) };
}

test("approves the exact spend once, requotes and keeps the original slippage floor", async () => {
  const f = fixture({ allowance: 3n, requoted: 995n });
  const result = await f.run();
  assert.equal(result.received, 1020n);
  assert.equal(result.decimals, 6);
  assert.deepEqual(f.quotes, [10, 11]);
  assert.deepEqual(Array.from(swap.decodeFunctionData("buy", f.writes[1].data)), [target, 25n, 990n, 1131n]);
  assert.deepEqual(f.progress.filter(p => p.hash).map(p => [p.kind,p.stage,p.hash]), [
    ["approval","approval_confirming",id("tx0")], ["approval","success",id("tx0")],
    ["swap","confirming",id("tx1")], ["swap","success",id("tx1")],
  ]);
});

test("a changed wallet context or excessive price move after approval stops the swap", async () => {
  for (const [opts, message] of [[{ changeAfterApproval: true }, /wallet or deployment changed/], [{ requoted: 980n }, /slippage limit/]]) {
    const f = fixture(opts);
    await assert.rejects(f.run(), message);
    assert.equal(f.writes.length, 1);
  }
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
  assert.equal(f.progress.at(-1).stage, "failed");
});

test("records both hashes of a repriced buy and verifies the replacement fill", async () => {
  const f = fixture({ allowance: 25n, replacement: "repriced" });
  const result = await f.run();
  assert.equal(result.hash, id("replacement"));
  const replaced = f.progress.find(p => p.stage === "replaced");
  assert.equal(replaced.replacedHash, id("tx0"));
  assert.equal(replaced.hash, result.hash);
  assert.equal(f.progress.at(-1).received, 1020n);
});

test("cancelled, different-call replaced, and reverted swaps never report a fill", async () => {
  for (const [option, status, message] of [
    [{ replacement: "cancelled" }, "cancelled", /cancelled/],
    [{ replacement: "replaced" }, "replaced", /different call/],
    [{ revert: true }, "reverted", () => true],
  ]) {
    const f = fixture({ allowance: 25n, ...option });
    await assert.rejects(f.run(), message);
    assert.equal(f.progress.at(-1).transactionStatus, status);
    assert.equal(f.progress.some(p => p.received !== undefined), false);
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
  assert(!f.progress.some(p => p.message?.includes("cooling down")));
});
