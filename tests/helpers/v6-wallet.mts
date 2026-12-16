import assert from "node:assert/strict";
import { expect as baseExpect, type Browser, type Page } from "@playwright/test";
import { Interface, getAddress, keccak256 } from "ethers";
import { validEntry } from "../../frontend/src/fusion/live/journal.js";
import { hashValue } from "../../frontend/src/fusion/live/units.js";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { save } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "./assert-values.cts";
import { browserPage } from "./browser-runtime.cts";
import { checkMetadata } from "./launch-pair.mts";
import { transactionEnvelope } from "./wallet-request.cts";
import { cap, origin, type BrowserFork } from "./v6-fork.mts";
import { broadcast, receiptOf, type Operation } from "./v6-journal.mts";
import { button, type Review, type Stage } from "./v6-review.mts";

const expect = baseExpect.configure({ timeout: 90_000 });
const erc20 = new Interface(INDEX_ERC20_ABI);
const factory = new Interface(STRATEGY_FACTORY_ABI);
const vault = new Interface(STRATEGY_VAULT_ABI);
const reads = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getCode", "eth_getBalance",
  "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_blockNumber", "eth_call",
  "eth_getLogs", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice", "eth_maxPriorityFeePerGas"]);

export async function entries(page: Page) {
  const rows = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("fusion.transaction-journal");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<unknown[]>((resolve, reject) => {
        const request = db.transaction("operations").objectStore("operations").getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  });
  assert(rows.every(validEntry));
  return rows;
}

export function creation(data: string, review: Extract<Review, { name: string }>) {
  const decoded = factory.decodeFunctionData("createPortfolio", data);
  assert.equal(factory.encodeFunctionData("createPortfolio", decoded), data);
  const [config, tuple] = decoded;
  assert.equal(config.name, review.name);
  assert.equal(config.symbol, review.symbol);
  assert.equal(config.maxQuote, cap);
  assert.deepEqual(Array.from(config.fees), [review.rate, review.rate, review.weights[0]]);
  assert.deepEqual(Array.from(tuple), review.weights);
  assert.deepEqual(Array.from(config.assets), review.rows.map(item => item.token));
  assert.deepEqual(Array.from(config.amounts), review.rows.map(item => item.amount));
  const uri = stringValue(config.metadataURI);
  if (review.inline) {
    const expected = JSON.stringify({ name: review.name, symbol: review.symbol, description: "" });
    assert.equal(uri, "data:application/json," + encodeURIComponent(expected));
  } else assert.equal(new URL(uri).origin, origin.origin);
  return { uri, salt: stringValue(config.salt), deadline: bigintValue(config.deadline), weights: arrayValue(tuple).map(bigintValue) };
}

// Compare the browser's persisted review with the exact L4/detail numbers
// *before* signing, including the approval where the calldata has no weights.
async function checkIntent(page: Page, fork: BrowserFork, review: Review, target: string, tx: ReturnType<typeof transactionEnvelope>) {
  const dataHash = keccak256(tx.data);
  const active = (await entries(page)).filter(item => item.active && item.dataHash === dataHash);
  assert.equal(active.length, 1);
  const [entry] = active;
  assert.equal(entry.status, "unknown");
  assert.equal(getAddress(entry.account), getAddress(tx.from));
  assert.equal(getAddress(entry.target), getAddress(tx.to));
  assert.equal(entry.value, 0n);
  const { strategy } = entry;
  assert(strategy);
  assert.equal(getAddress(strategy.target), target);
  assert.equal(strategy.kind, "name" in review ? "create" : review.kind === "buy" ? "deposit" : "redeem");
  assert.equal(strategy.maxUsdc, review.kind === "sell" ? 0n : review.bound);
  assert.equal((await fork.rpc.getBlock(strategy.quoteBlock.number))?.hash, strategy.quoteBlock.hash);
  assert.equal(strategy.shares, review.shares);
  assert.equal(strategy.gross, review.gross);
  assert.equal(strategy.childTotal, review.childFee);
  assert.deepEqual(strategy.weights, review.weights.map(Number));
  assert.equal(strategy.assetsHash, hashValue([review.rows.map(r => r.token.toLowerCase()), review.rows.map(r => r.amount)]));
  const { totalFee, protocol, creator, basket, avantis } = review.fee;
  assert.equal(strategy.feesHash, hashValue({ gross: review.gross, total: totalFee, protocol, creator, accumulation: basket,
    strategy: { weights: strategy.weights, avantis } }));
  return entry;
}

async function validate(page: Page, fork: BrowserFork, review: Review, target: string,
  tx: ReturnType<typeof transactionEnvelope>, image: string | undefined) {
  const { rpc, cash, identity } = fork;
  const { creator, buyer, manifest } = identity;
  const creating = "name" in review;
  const from = creating ? creator : buyer;
  assert.equal(getAddress(tx.from), from);
  assert.equal(BigInt(tx.value), 0n);
  if (tx.chainId !== undefined) assert.equal(BigInt(tx.chainId), 31337n);
  const entry = await checkIntent(page, fork, review, target, tx);
  const to = getAddress(tx.to);
  if (to === manifest.settlementToken) {
    assert.equal(entry.step, "approval");
    assert.notEqual(review.kind, "sell");
    assert.equal(tx.data, erc20.encodeFunctionData("approve", [target, review.bound]));
    assert.equal(await cash.allowance(from, target), 0n);
    assert(await cash.balanceOf(from) >= review.bound);
    assert.equal(erc20.decodeFunctionResult("approve", await rpc.call({ from, to, data: tx.data }))[0], true);
  } else {
    assert.equal(to, target);
    if (review.kind !== "sell") assert.equal(await cash.allowance(from, target), review.bound);
    if (creating) {
      assert.equal(entry.step, "create");
      const { uri, salt, deadline } = creation(tx.data, review);
      if (!review.inline) {
        assert(image);
        await checkMetadata(uri, fork.origin, review.symbol, image);
      }
      assert.equal(salt, entry.intentId);
      assert.equal(deadline, BigInt(entry.expiresAt));
      const predicted = addressValue(await fork.factory.predictVault(from, salt));
      assert(entry.launch);
      assert.equal(getAddress(entry.launch.vault), predicted);
      assert.equal(getAddress(entry.launch.share), predicted);
      assert.equal(await rpc.getCode(predicted), "0x");
      assert.equal(factory.decodeFunctionResult("createPortfolio", await rpc.call({ from, to, data: tx.data }))[0], predicted);
    } else {
      const buy = review.kind === "buy";
      const method = buy ? "depositQuote" : "redeemQuote";
      assert.equal(entry.step, buy ? "deposit" : "redeem");
      assert.equal(tx.data, vault.encodeFunctionData(method, [review.shares, review.bound, entry.expiresAt]));
      const simulated = vault.decodeFunctionResult(method, await rpc.call({ from, to, data: tx.data }))[0];
      assert.equal(simulated, buy ? review.gross : review.gross - review.fee.totalFee);
    }
  }
  return entry;
}

export async function wallet(browser: Browser, fork: BrowserFork, directory: string, role: "creator" | "buyer", stage: Stage, options: { touch?: boolean; reloadDuringBuy?: boolean; videoDir?: string; storageState?: string } = {}) {
  const page = await browserPage(browser.newPage({ hasTouch: options.touch, storageState: options.storageState,
    recordVideo: options.videoDir ? { dir: options.videoDir } : undefined, viewport: { width: 1440, height: 1100 }, reducedMotion: "reduce" }));
  const account = fork.identity[role];
  let authorized = true;
  let send: ((tx: ReturnType<typeof transactionEnvelope>) => Promise<string>) | undefined;
  let failure: unknown;
  page.on("pageerror", error => { failure ??= error; });
  await page.exposeBinding("originalWallet", async ({ frame }, input: unknown) => {
    try {
      assert(frame === page.mainFrame() && new URL(frame.url()).origin === fork.origin.origin);
      const request = recordValue(input), method = stringValue(request.method);
      const params = arrayValue(request.params ?? []);
      if (method === "eth_requestAccounts") authorized = true;
      if (method === "eth_accounts" || method === "eth_requestAccounts") return authorized ? [account] : [];
      if (method === "eth_sendTransaction") {
        assert(send && params.length === 1);
        return await send(transactionEnvelope(params[0]));
      }
      assert(reads.has(method));
      return await fork.rpc.send(method, params);
    } catch (error) {
      // Some read calls (e.g. gas estimation) can legitimately revert.
      if (recordValue(input).method === "eth_sendTransaction") failure ??= error;
      throw new Error("V6 wallet request failed");
    }
  });
  await page.addInitScript(() => {
    const listeners = new Set<(value: unknown) => void>();
    window.disconnectTestWallet = () => listeners.forEach(listener => listener([]));
    window.ethereum = {
      async request(value) {
        const response = await window.originalWallet(value);
        if (value.method === "eth_sendTransaction" && response === "rejected")
          throw Object.assign(new Error("User rejected the request"), { code: 4001 });
        return response;
      },
      on(event, listener) { if (event === "accountsChanged") listeners.add(listener); },
      removeListener(event, listener) { if (event === "accountsChanged") listeners.delete(listener); },
    };
  });

  function healthy() { if (failure) throw failure; }
  async function disconnect() {
    authorized = false;
    await page.evaluate(() => window.disconnectTestWallet());
  }
  async function reject(review: Review, destination: string) {
    let rejected = false;
    send = async tx => {
      assert(!rejected);
      const intent = await validate(page, fork, review, destination, tx, undefined);
      save(directory + "/rejected.json", { review, intent });
      rejected = true;
      return "rejected";
    };
    try {
      await button(page, "name" in review ? "Launch portfolio" : review.kind === "buy" ? "Confirm buy" : "Confirm sale").click();
      await expect.poll(() => failure !== undefined || rejected).toBe(true);
      healthy();
    } finally { send = undefined; }
  }
  async function sign(review: Review, destination: string, image?: string) {
    const { kind } = review, creating = "name" in review;
    const approval: Operation | undefined = kind === "sell" ? undefined : `${kind}-approval`;
    const target = creating ? fork.identity.manifest.contracts.factory : destination;
    const confirm = button(page, creating ? "Launch portfolio" : kind === "buy" ? "Confirm buy" : "Confirm sale");
    save(directory + "/" + kind + "-review.json", review);
    stage(kind + "-sign");
    await expect(confirm).toBeVisible();
    assert(await confirm.isEnabled(), "SIGNING_DISABLED");
    healthy();
    let next: Operation | undefined = approval ?? kind;
    let fingerprint: string | undefined;
    const submitted: Operation[] = [];
    send = async tx => {
      healthy();
      const operation = next;
      assert(operation);
      next = undefined;
      assert.equal(getAddress(tx.from), account);
      assert.equal(getAddress(tx.to), operation === approval ? fork.identity.manifest.settlementToken : target);
      stage(operation + "-wallet");
      const intent = await validate(page, fork, review, target, tx, image);
      fingerprint ??= intent.review;
      assert.equal(intent.review, fingerprint);
      const { block, dataHash, nonceHint, expiresAt, strategy } = intent;
      save(directory + "/" + operation + "-wallet.json", { block, dataHash, nonceHint, expiresAt, strategy, fingerprint });
      const hash = await broadcast(fork, directory, operation, { ...tx, from: account, to: getAddress(tx.to) }, intent);
      if (operation === "buy" && options.reloadDuringBuy) {
        // Lose the wallet response after broadcast. Recovery must find the original call by nonce.
        stage("reload-before-hash");
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("[data-live-block]").waitFor();
      }
      submitted.push(operation);
      if (operation === approval) next = kind;
      return hash;
    };
    try {
      await confirm.click();
      await expect.poll(() => failure !== undefined || submitted.includes(kind)).toBe(true);
      healthy();
      stage(kind + "-receipts");
      const mined = await receiptOf(fork, directory, kind);
      const { receipt } = mined;
      if (approval) {
        const approved = await receiptOf(fork, directory, approval);
        assert(approved.receipt.blockNumber < receipt.blockNumber);
        assert.equal(await fork.cash.allowance(account, target, { blockTag: approved.receipt.blockNumber }), review.bound);
        assert.equal(await fork.cash.allowance(account, target, { blockTag: receipt.blockNumber }), 0n);
      }
      await expect.poll(async () => (await entries(page)).find(item => item.hashes.includes(receipt.hash))?.status).toBe("confirmed");
      healthy();
      return mined;
    } finally { send = undefined; }
  }
  return { page, sign, healthy, reject, disconnect };
}
