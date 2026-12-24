import { checkSeedFunds } from "../../../scripts/demo/seed-client";
import { testDouble } from "../../helpers/test-double.cts";
("use strict");
import test = require("node:test");
import assert = require("node:assert/strict");
import { Interface, JsonRpcProvider, parseEther, toQuantity, type JsonRpcPayload } from "ethers";
import { accounts, additionalSeedWallets, additionalWalletsFor, assets } from "../../../scripts/demo/accounts.cts";
import {
  canFundFirstPurchase,
  fundAdditionalWallets,
  additionalStableDeficit,
  topUpDemoWallets,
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

/** An automining fork that knows only USDC minting. Every transaction charges its sender one fee. */
class MintingFork extends JsonRpcProvider {
  readonly eth = new Map<string, bigint>();
  readonly usdc = new Map<string, bigint>();
  private readonly impersonated = new Set<string>();
  private readonly sent = new Map<string, { from: string; to: string; input: string; block: number }>();
  private readonly coder = new Interface(["function balanceOf(address) view returns(uint256)",
    "function masterMinter() view returns(address)", "function mint(address,uint256)",
    "function configureMinter(address,uint256) returns(bool)", "function removeMinter(address) returns(bool)"]);
  private tip = 100;
  constructor() { super("http://127.0.0.1:1", 31337, { staticNetwork: true, cacheTimeout: -1, batchStallTime: 0 }); }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]) {
    return (Array.isArray(payload) ? payload : [payload]).map(({ id, method, params }) => {
      assert(Array.isArray(params));
      return { id, result: this.answer(method, params) };
    });
  }
  private hash(n: number) { return "0x" + n.toString(16).padStart(64, "0"); }
  private answer(method: string, [first, second]: unknown[]): unknown {
    switch (method) {
      case "eth_accounts": return [...accounts().map(({ address }) => address), ...this.impersonated];
      case "eth_blockNumber": return toQuantity(this.tip);
      case "eth_estimateGas": return toQuantity(60_000);
      case "eth_getBalance": return toQuantity(this.eth.get(String(first).toLowerCase()) ?? 0n);
      case "anvil_setBalance": this.eth.set(String(first).toLowerCase(), BigInt(String(second))); return null;
      case "anvil_impersonateAccount": this.impersonated.add(String(first)); return null;
      case "anvil_stopImpersonatingAccount": this.impersonated.delete(String(first)); return null;
      case "evm_mine": this.tip++; return "0x0";
      case "eth_call": return this.read(first as { data: string });
      case "eth_sendTransaction": return this.execute(first as { from: string; to: string; data: string });
      case "eth_getTransactionByHash": return this.transaction(String(first));
      case "eth_getTransactionReceipt": return this.receipt(String(first));
      case "eth_getBlockByNumber": return { number: toQuantity(this.tip), hash: this.hash(this.tip), parentHash: this.hash(this.tip - 1),
        timestamp: "0x1", nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x1", gasUsed: "0x0",
        miner: "0x" + "0".repeat(40), extraData: "0x", baseFeePerGas: "0x1", transactions: [] };
      default: return assert.fail("Unexpected RPC method " + method);
    }
  }
  private read({ data }: { data: string }) {
    const call = this.coder.parseTransaction({ data });
    assert(call);
    return this.coder.encodeFunctionResult(call.name, [call.name === "masterMinter" ? "0x" + "7".repeat(40)
      : this.usdc.get(String(call.args[0]).toLowerCase()) ?? 0n]);
  }
  private execute({ from, to, data }: { from: string; to: string; data: string }) {
    const call = this.coder.parseTransaction({ data }), sender = from.toLowerCase();
    assert(call);
    if (call.name === "mint") {
      const wallet = String(call.args[0]).toLowerCase();
      this.usdc.set(wallet, (this.usdc.get(wallet) ?? 0n) + BigInt(call.args[1]));
    }
    this.eth.set(sender, (this.eth.get(sender) ?? 0n) - 55_503_000_388_521n);
    const hash = this.hash(0xabc000 + ++this.tip);
    this.sent.set(hash, { from, to, input: data, block: this.tip });
    return hash;
  }
  private mined(hash: string) {
    const tx = this.sent.get(hash);
    assert(tx, "Unknown transaction " + hash);
    return { from: tx.from, to: tx.to, blockNumber: toQuantity(tx.block), blockHash: this.hash(tx.block), transactionIndex: "0x0" };
  }
  private transaction(hash: string) {
    return { ...this.mined(hash), hash, input: this.sent.get(hash)?.input, type: "0x0", nonce: "0x0", gas: "0xea60", gasPrice: "0x1",
      value: "0x0", chainId: toQuantity(31337), v: "0x1b", r: this.hash(1), s: this.hash(1) };
  }
  private receipt(hash: string) {
    return { ...this.mined(hash), transactionHash: hash, status: "0x1", type: "0x0", contractAddress: null, gasUsed: "0xea60",
      cumulativeGasUsed: "0xea60", effectiveGasPrice: "0x1", logs: [], logsBloom: "0x" + "0".repeat(512) };
  }
}

test("a top-up refunds the gas of the wallet that mints, even when it started exactly at its target", async () => {
  const fork = new MintingFork(), target = parseEther(assets.ETH.amount), full = 1_000_000_000_000n;
  const wallets = accounts().map(({ address }) => address.toLowerCase());
  for (const wallet of wallets) { fork.eth.set(wallet, target); fork.usdc.set(wallet, full); }
  // Two wallets traded since the last top-up, so wallet 0 has to mint for them.
  for (const index of [17, 18]) {
    fork.eth.set(wallets[index], target - 1n);
    fork.usdc.set(wallets[index], full - 756_435n);
  }
  try {
    const evidence = await topUpDemoWallets(fork);
    for (const wallet of wallets) {
      assert.equal(fork.eth.get(wallet), target);
      assert.equal(fork.usdc.get(wallet), full);
    }
    assert.deepEqual(evidence.wallets.filter(({ ethSet }) => ethSet !== null).map(({ index }) => index), [0, 17, 18]);
    assert.deepEqual(evidence.wallets.filter(({ usdcMinted }) => usdcMinted !== "0").map(({ index }) => index), [17, 18]);
  } finally { fork.destroy(); }
});
