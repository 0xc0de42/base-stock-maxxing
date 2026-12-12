import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect as baseExpect, type Page } from "@playwright/test";
import { Contract, Interface, JsonRpcProvider, formatUnits, getAddress, parseUnits, type TransactionReceipt } from "ethers";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, INDEX_ERC20_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import type { Entry } from "../../frontend/src/fusion/live/journal.js";
import { recordValue, stringValue, arrayValue } from "../helpers/assert-values.cts";
import { installAssetLoadFixture } from "../helpers/asset-load-fixture.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import type { WalletListener, WalletRequest } from "../helpers/browser-globals.js";
import { catalogToken } from "../helpers/catalog-snapshot.mts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";

const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:13000");
const endpoint = new URL(process.env.LOCAL_BASE_RPC_URL ?? "http://127.0.0.1:18545");
assert(["localhost", "127.0.0.1"].includes(origin.hostname));
assert.equal(origin.href, `http://${origin.hostname}:${origin.port}/`);
assert.equal(endpoint.href, `http://127.0.0.1:${endpoint.port}/`);
const imageFile = process.env.VAULT_BROWSER_UPLOAD;
assert.equal(process.env.CLAIM_LOCAL_VAULT_BROWSER_WRITES, "1",
  "Set CLAIM_LOCAL_VAULT_BROWSER_WRITES=1 to use the dedicated demo wallets on the local fork.");
const directory = path.resolve(process.env.EVIDENCE_DIR ?? "test-results/clanker-vault/browser");
await mkdir(directory, { recursive: true });
const rpc = new JsonRpcProvider(endpoint.href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();
const expect = baseExpect.configure({ timeout: 60_000 });
const liveCatalog = process.env.VAULT_BROWSER_LIVE_CATALOG === "1";
const asset = { token: "0x5e5a06bC36e70A8af64316472DE18f3ceF94ccCc", symbol: "USOV", name: "USOV" };
const indexed = process.env.VAULT_BROWSER_INDEXED === "1";
const mixed = indexed || process.env.VAULT_BROWSER_BASE_MARKETS === "1";
if (mixed) assert(liveCatalog, "Base markets require the live catalog.");
const picks = indexed ? [
  { symbol: "MILF", token: "0x2d4bCC58fd1B101ae71c4B15C02178e1fBe777dF", tab: "Clanker", kind: 3n },
  { symbol: "Conway", token: "0x86Cdd90bc48f7b5a866fEaAF5023B8802Dc2Ab07", tab: "Clanker", kind: 3n },
  { symbol: "noice", token: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", tab: "Clanker", kind: 3n },
] : mixed ? [
  { symbol: "AX1", token: "0x0947FB7076BFa307796F8fd533055f6016C6cccC", tab: "Clanker", kind: 2n },
  { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", tab: "Stocks", kind: 1n },
] : [{ ...asset, tab: "Clanker", kind: 2n }];
const depositCap = 5_000_000n;
const seedCap = 5_000_000n;
const submissions: Array<ReturnType<typeof transactionEnvelope> & { hash: string; operation: string }> = [];
const pageErrors: string[] = [];
const evidence: Record<string, unknown> = { status: "failed", submissions, pageErrors,
  picker: liveCatalog ? "Running catalog and real local fork" : "USOV availability fixture; funded execution from real local Base fork" };
const factoryAbi = new Interface(FEE_VAULT_FACTORY_ABI);
const vaultAbi = new Interface(FEE_VAULT_ABI);
const erc20Abi = new Interface(INDEX_ERC20_ABI);
let page: Page | undefined;

function event(receipt: TransactionReceipt, abi: Interface, contract: string, name: string) {
  const topic = abi.getEvent(name)?.topicHash;
  assert(topic, name);
  const log = receipt.logs.filter(item => getAddress(item.address) === contract && item.topics[0] === topic);
  assert.equal(log.length, 1, `Expected one ${name} event from ${contract}`);
  return abi.decodeEventLog(name, log[0].data, log[0].topics);
}

function checkFee(receipt: TransactionReceipt, vault: string, holder: string, deposit: boolean) {
  const { gross, totalFee, protocolFee, creatorFee, accumulationFee, isDeposit, holder: who } =
    event(receipt, vaultAbi, vault, "FeeCharged");
  assert.equal(who, holder);
  assert.equal(isDeposit, deposit);
  assert.equal(totalFee, (gross * 2n + 99n) / 100n);
  assert.equal(protocolFee, totalFee / 4n);
  const remainder = totalFee - protocolFee;
  assert.equal(creatorFee, remainder * 3n / 10n);
  assert.equal(accumulationFee, remainder - creatorFee);
  return { gross, totalFee, protocolFee, creatorFee, accumulationFee };
}

async function receiptOf(operation: string): Promise<TransactionReceipt> {
  await expect.poll(() => submissions.filter(tx => tx.operation === operation).length).toBe(1);
  const { hash } = submissions.find(tx => tx.operation === operation) ?? assert.fail(operation);
  const receipt = await rpc.waitForTransaction(hash, 1, 30_000);
  assert(receipt);
  assert.equal(receipt.status, 1, `${operation} reverted`);
  await writeFile(path.join(directory, `${operation}-receipt.json`),
    JSON.stringify(await rpc.send("eth_getTransactionReceipt", [hash]), null, 2));
  return receipt;
}

async function journalStatus(walletPage: Page, hash: string) {
  return walletPage.evaluate(async value => {
    const open = indexedDB.open("fusion.transaction-journal");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      if (!db.objectStoreNames.contains("operations")) return undefined;
      const read = db.transaction("operations").objectStore("operations").getAll();
      const entries = await new Promise<Entry[]>((resolve, reject) => {
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      return entries.find(entry => entry.hashes.includes(value))?.status;
    } finally { db.close(); }
  }, hash);
}

async function nestedFeeDisclosure(walletPage: Page, side: "buy" | "sell") {
  const nested = walletPage.getByLabel("Fees including child vaults");
  const parent = walletPage.getByLabel("Fee breakdown");
  const amount = (text: string) => parseUnits(text.replace(/^-/, "").replace(/ USDC$/, ""), 6);
  const child = amount(await nested.getByText(`Child vault ${side} fees`, { exact: true }).locator("..").locator("dd").innerText());
  const combined = amount(await nested.getByText(/^Total vault fees \(.*% effective\)$/).locator("..").locator("dd").innerText());
  const own = amount(await parent.getByText(side === "buy" ? "Buy fee" : "Sell fee", { exact: true }).locator("..").locator("dd").innerText());
  assert(child > 0n && own > 0n);
  assert.equal(combined, child + own);
  return { child, own, combined };
}

try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const appConfig = recordValue(await (await fetch(new URL("/api/config", origin))).json());
  const manifest = parseIndexDeployment(appConfig.indexDeployment ?? appConfig.manifest);
  assert.equal(manifest.executionVersion, 5, "Expected the running version 5 application");
  assert.equal(manifest.chainId, 31337);
  const factory = getAddress(manifest.contracts.factory), usdc = getAddress(manifest.settlementToken);
  const execution = new Contract(manifest.contracts.executor, ["function assetKind(address) view returns(uint8)"], rpc);
  for (const pick of picks) assert.equal(await execution.assetKind(pick.token), pick.kind);
  const accounts = arrayValue(await rpc.send("eth_accounts", [])).map(value => getAddress(stringValue(value)));
  const creator = accounts[18], buyer = accounts[17];
  assert(creator && buyer);
  const cash = new Contract(usdc, erc20Abi, rpc);
  assert((await cash.balanceOf(creator)) >= seedCap && (await cash.balanceOf(buyer)) >= depositCap);
  const protocolRecipient = await new Contract(factory, ["function protocolRecipient() view returns(address)"], rpc).protocolRecipient();
  assert(![creator, buyer].includes(protocolRecipient));
  let account = creator, vaultAddress: string | undefined, hiddenReceipt: string | undefined;
  const nestedVault = process.env.VAULT_BROWSER_NESTED_VAULT ? getAddress(process.env.VAULT_BROWSER_NESTED_VAULT) : undefined;
  const symbol = indexed ? "BTRIO" : mixed ? "BSLDR" : `V${Date.now().toString(36).slice(-7).toUpperCase()}`;
  evidence.symbol = symbol;
  page = await browserPage(browser.newPage({ viewport: { width: 1440, height: 1100 } }));
  page.setDefaultTimeout(30_000);
  page.on("pageerror", error => pageErrors.push(error.message));
  if (!liveCatalog) await installAssetLoadFixture(page, origin.href, [catalogToken(asset, "clanker")]);
  await page.route("**/api/rpc", async route => {
    if (!hiddenReceipt) { await route.continue(); return; }
    const request = route.request().postDataJSON() as { id: number; method: string; params?: string[] } | Array<{ id: number; method: string; params?: string[] }>;
    const ids = [...(Array.isArray(request) ? request : [request])]
      .filter(call => call?.method === "eth_getTransactionReceipt" && call.params?.[0] === hiddenReceipt)
      .map(call => call.id);
    if (!ids.length) { await route.continue(); return; }
    const response = await route.fetch();
    const json = await response.json();
    const hide = (item: { id: number }) => ids.includes(item.id) ? { jsonrpc: "2.0", id: item.id, result: null } : item;
    await route.fulfill({ response, json: Array.isArray(json) ? json.map(hide) : hide(json) });
  });
  await page.exposeFunction("originalWallet", async ({ method, params = [] }: WalletRequest) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
    if (method === "wallet_switchEthereumChain") return null;
    if (method === "eth_getTransactionReceipt" && hiddenReceipt && params[0] === hiddenReceipt) return null;
    if (method !== "eth_sendTransaction") {
      assert(/^eth_(get|chainId|blockNumber|call|estimateGas|feeHistory|gasPrice|maxPriorityFeePerGas)/.test(method), method);
      return rpc.send(method, params);
    }
    const tx = transactionEnvelope(params[0]);
    assert.equal(getAddress(tx.from), account);
    assert.equal(BigInt(tx.value), 0n);
    let operation: string;
    switch (getAddress(tx.to)) {
      case usdc: {
        const [spender, limit] = erc20Abi.decodeFunctionData("approve", tx.data);
        const creating = account === creator;
        assert((creating ? [factory] : [vaultAddress, nestedVault]).includes(spender));
        assert.equal(limit, creating ? seedCap : depositCap);
        operation = creating ? "seed-approval" : spender === nestedVault ? "nested-deposit-approval" : "deposit-approval";
        break;
      }
      case factory: {
        assert.equal(account, creator);
        const [config] = factoryAbi.decodeFunctionData("createPortfolio", tx.data);
        assert.equal(config.symbol, symbol);
        assert.equal(config.maxQuote, seedCap);
        assert.deepEqual(Array.from(config.assets), picks.map(pick => getAddress(pick.token)));
        assert.equal(config.fees.depositRate, 2_000_000n);
        assert.equal(config.fees.withdrawalRate, 2_000_000n);
        assert.equal(config.fees.accumulationBps, 7_000n);
        operation = "creation";
        break;
      }
      case vaultAddress: case nestedVault: {
        assert.equal(account, buyer);
        const prefix = getAddress(tx.to) === nestedVault ? "nested-" : "";
        const call = vaultAbi.parseTransaction({ data: tx.data });
        assert(call);
        if (call.name === "depositQuote") {
          assert.equal(call.args.maxQuote, depositCap);
          operation = prefix + "deposit";
        } else {
          assert.equal(call.name, "redeemQuote");
          assert(call.args.minQuote > 0n);
          operation = prefix + "redemption";
        }
        break;
      }
      default: throw new Error(`Unexpected wallet target ${tx.to}`);
    }
    assert(!submissions.some(tx => tx.operation === operation), `Repeated wallet operation ${operation}`);
    const hash = stringValue(await rpc.send(method, params));
    if (operation === "deposit") hiddenReceipt = hash;
    submissions.push({ ...tx, operation, hash });
    return hash;
  });
  await page.addInitScript(() => {
    const listeners = new Set<WalletListener>();
    window.ethereum = {
      request: value => window.originalWallet(value),
      on: (event, listener) => { if (event === "accountsChanged") listeners.add(listener); },
      removeListener: (event, listener) => { if (event === "accountsChanged") listeners.delete(listener); },
    };
    window.originalChangeAccount = value => { for (const listener of listeners) listener([value]); };
  });

  console.log("Clanker vault browser: review and launch");
  await page.goto(new URL("/launch", origin).href);
  await page.locator("[data-live-block]").waitFor();
  await page.locator("#fusion-create-name").fill(indexed ? "Base Trio" : mixed ? "Base Leaders" : "Browser QA Vault");
  await page.locator("#fusion-create-symbol").fill(symbol);
  if (imageFile) {
    await page.locator("#launch-image").setInputFiles(imageFile);
    await expect(page.locator('label[for="launch-image"] img')).toHaveAttribute("src", /^data:image\//);
  }
  await page.getByRole("button", { name: /^02 Basket$/ }).click();
  const picker = page.locator("#launch-assets");
  for (const pick of picks) {
    if (mixed) await picker.getByRole("button", { name: pick.tab, exact: true }).click();
    await picker.locator("input").first().fill(indexed ? pick.token : pick.symbol);
    await picker.locator(`[data-row-key="${pick.token}" i]`).click();
  }
  await page.locator("#launch-weights").getByRole("button", { name: "Spread 100%", exact: true }).click();
  await expect(page.locator("#fusion-create-budget, #fusion-create-slippage")).toHaveCount(0);
  await page.getByRole("button", { name: /^03 Fee$/ }).click();
  await expect(page.locator("#fusion-vault-buyTax")).toHaveValue("2");
  await expect(page.locator("#fusion-vault-sellTax")).toHaveValue("2");
  await expect(page.locator("#fusion-vault-acc")).toHaveValue("70");
  const previews = page.getByRole("region", { name: "Strategy previews" });
  for (const name of ["Buyback & burn", "Revvy", "Avantis", "Lighter LLP", "Hyperliquid HLP"])
    await expect(previews.getByText(name, { exact: true })).toBeVisible();
  await expect(previews.getByText("Unavailable", { exact: true })).toHaveCount(5);
  await expect(previews.locator("button, input, select")).toHaveCount(0);
  await previews.screenshot({ path: path.join(directory, "strategy-previews.png") });
  await page.getByRole("button", { name: /^04 / }).click();
  await expect(page.getByLabel("Fee breakdown")).toContainText("Seed capital after fee");
  await expect(page.getByText("First purchase", { exact: true }).locator("..")).toContainText("5 USDC");
  await page.screenshot({ path: path.join(directory, "launch-review.png"), fullPage: true });
  const beforeCreatorCash = await cash.balanceOf(creator);
  await page.getByRole("button", { name: "Launch portfolio", exact: true }).click();
  const creation = await receiptOf("creation");
  const created = event(creation, factoryAbi, factory, "PortfolioCreated");
  vaultAddress = getAddress(created.vault);
  const vault = new Contract(vaultAddress, vaultAbi, rpc);
  if (imageFile) {
    const uri = new URL(stringValue(await vault.metadataURI()));
    assert.equal(uri.origin, `http://127.0.0.1:${origin.port}`);
    assert.match(uri.pathname, /^\/api\/identity\/[a-f0-9]{64}$/);
    const metadata = await fetch(uri);
    assert.equal(metadata.status, 200);
    const stored = recordValue(await metadata.json());
    assert.equal(stored.symbol, symbol);
    assert.match(stringValue(stored.image), /^data:image\//);
    evidence.metadataURI = uri.href;
  }
  const seedFee = checkFee(creation, vaultAddress, creator, true);
  const seedShares = await vault.balanceOf(creator);
  assert.equal(created.token, vaultAddress);
  assert.equal(created.spent, seedFee.gross);
  assert.equal(beforeCreatorCash - await cash.balanceOf(creator), seedFee.gross);
  assert.equal(seedShares, (seedFee.gross - seedFee.totalFee) * 10n ** 12n);
  assert.equal(await vault.totalSupply(), seedShares);
  assert.equal(await vault.cashBalance(), seedFee.accumulationFee);
  evidence.creation = { vaultAddress, shares: seedShares, hash: creation.hash, fee: seedFee };
  await expect(page.getByRole("heading", { name: symbol, exact: true })).toBeVisible();
  assert.equal(await journalStatus(page, creation.hash), "confirmed");

  console.log("Clanker vault browser: buy and recover the pending receipt after reload");
  account = buyer;
  await page.evaluate(value => window.originalChangeAccount(value), buyer);
  await expect(page.getByRole("button", { name: `${buyer.slice(0, 6)}…${buyer.slice(-4)}`, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Buy with USDC", exact: true }).click();
  await page.getByLabel("USDC to spend", { exact: true }).fill("5");
  await page.getByRole("button", { name: "Review quote", exact: true }).click();
  await expect(page.getByLabel("Fee breakdown")).toContainText("Net into the vault");
  await page.screenshot({ path: path.join(directory, "deposit-review.png"), fullPage: true });
  const beforeBuyCash = await cash.balanceOf(buyer);
  await page.getByRole("button", { name: "Confirm buy", exact: true }).click();
  const deposit = await receiptOf("deposit");
  await expect.poll(() => journalStatus(page!, deposit.hash)).toBe("pending");
  await page.reload({ waitUntil: "commit" });
  hiddenReceipt = undefined;
  await expect(page.getByRole("heading", { name: symbol, exact: true })).toBeVisible();
  await expect.poll(() => journalStatus(page!, deposit.hash)).toBe("confirmed");
  assert.equal(submissions.filter(tx => tx.operation === "deposit").length, 1);
  const bought = event(deposit, vaultAbi, vaultAddress, "Deposited");
  const boughtFee = checkFee(deposit, vaultAddress, buyer, true);
  assert.equal(beforeBuyCash - await cash.balanceOf(buyer), boughtFee.gross);
  assert.equal(bought.spentQuote, boughtFee.gross);
  assert(boughtFee.gross <= depositCap);
  const shares: bigint = await vault.balanceOf(buyer);
  assert(shares > 0n);
  assert.equal(shares, bought.shares);
  evidence.deposit = { hash: deposit.hash, shares, fee: boughtFee, pendingBeforeReload: true, confirmedAfterReload: true };

  console.log("Clanker vault browser: review and sell to USDC");
  await page.getByRole("button", { name: "Sell to USDC", exact: true }).click();
  await expect(page.getByText("Receive basket assets instead of USDC", { exact: true })).toHaveCount(0);
  await page.getByLabel("Shares to sell", { exact: true }).fill(formatUnits(shares, 18));
  await page.getByRole("button", { name: "Review quote", exact: true }).click();
  await expect(page.getByLabel("Fee breakdown")).toContainText("Estimated USDC to your wallet");
  await expect(page.getByText("Minimum received after fee", { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(directory, "redemption-review.png"), fullPage: true });
  const beforeSellCash = await cash.balanceOf(buyer);
  await page.getByRole("button", { name: "Confirm sale", exact: true }).click();
  const redemption = await receiptOf("redemption");
  await expect.poll(() => journalStatus(page!, redemption.hash)).toBe("confirmed");
  const redeemed = event(redemption, vaultAbi, vaultAddress, "Redeemed");
  const soldFee = checkFee(redemption, vaultAddress, buyer, false);
  const redeemedTx = submissions.find(tx => tx.operation === "redemption") ?? assert.fail("Expected submitted sale");
  const minimum = vaultAbi.decodeFunctionData("redeemQuote", redeemedTx.data).minQuote;
  assert.equal(await cash.balanceOf(buyer) - beforeSellCash, redeemed.receivedQuote);
  assert.equal(redeemed.receivedQuote, soldFee.gross - soldFee.totalFee);
  assert(redeemed.receivedQuote >= minimum);
  assert.equal(await vault.balanceOf(buyer), 0n);
  assert.equal(await vault.totalSupply(), seedShares);
  const escrow = new Contract(await vault.feeEscrow(), ["function owed(address,address) view returns(uint256)"], rpc);
  assert.equal(await escrow.owed(protocolRecipient, usdc), seedFee.protocolFee + boughtFee.protocolFee + soldFee.protocolFee);
  assert.equal(await escrow.owed(creator, usdc), seedFee.creatorFee + boughtFee.creatorFee + soldFee.creatorFee);
  evidence.redemption = { hash: redemption.hash, received: redeemed.receivedQuote, minimum, fee: soldFee };
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Sell to USDC", exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(directory, "portfolio-mobile.png"), fullPage: true });

  if (nestedVault) {
    console.log("Clanker vault browser: buy and sell only the new shares in the seeded composite");
    const address = nestedVault;
    const composite = new Contract(address, vaultAbi, rpc);
    assert.equal(await composite.nestingDepth(), 1n);
    const compositeSymbol = stringValue(await composite.symbol());
    const children = arrayValue(await composite.constituents()).map(stringValue);
    const registry = new Contract(factory, factoryAbi, rpc);
    assert(children.length >= 2);
    for (const child of children) assert.equal(await registry.isVault(child), true);
    const before = submissions.length;
    const initialShares: bigint = await composite.balanceOf(buyer);
    const initialSupply: bigint = await composite.totalSupply();
    await page.goto(new URL(`/portfolio/${address}`, origin).href);
    await expect(page.getByRole("heading", { name: compositeSymbol, exact: true })).toBeVisible();
    await page.getByLabel("USDC to spend", { exact: true }).fill("5");
    await page.getByRole("button", { name: "Review quote", exact: true }).click();
    await expect(page.getByLabel("Fee breakdown")).toContainText("Net into the vault");
    const buyQuoteFees = await nestedFeeDisclosure(page, "buy");
    assert.equal(submissions.length, before);
    await page.screenshot({ path: path.join(directory, "nested-quote-mobile.png"), fullPage: true });
    await page.getByRole("button", { name: "Confirm buy", exact: true }).click();
    const nestedBuy = await receiptOf("nested-deposit");
    await expect.poll(() => journalStatus(page!, nestedBuy.hash)).toBe("confirmed");
    const purchased = BigInt(await composite.balanceOf(buyer)) - initialShares;
    assert(purchased > 0n);
    const buyFee = checkFee(nestedBuy, address, buyer, true);
    const childBuyFees = children.reduce((total, child) => total + BigInt(checkFee(nestedBuy, child, address, true).totalFee), 0n);
    assert(childBuyFees > 0n);

    await page.getByRole("button", { name: "Sell to USDC", exact: true }).click();
    await page.getByLabel("Shares to sell", { exact: true }).fill(formatUnits(purchased, 18));
    await page.getByRole("button", { name: "Review quote", exact: true }).click();
    const sellQuoteFees = await nestedFeeDisclosure(page, "sell");
    await page.screenshot({ path: path.join(directory, "nested-sale-mobile.png"), fullPage: true });
    const beforeCash = await cash.balanceOf(buyer);
    await page.getByRole("button", { name: "Confirm sale", exact: true }).click();
    const nestedSell = await receiptOf("nested-redemption");
    await expect.poll(() => journalStatus(page!, nestedSell.hash)).toBe("confirmed");
    const sellFee = checkFee(nestedSell, address, buyer, false);
    const childSellFees = children.reduce((total, child) => total + BigInt(checkFee(nestedSell, child, address, false).totalFee), 0n);
    assert(childSellFees > 0n);
    const proceeds = event(nestedSell, vaultAbi, address, "Redeemed").receivedQuote;
    const sale = submissions.find(tx => tx.operation === "nested-redemption") ?? assert.fail("Nested sale submission");
    const minimum = vaultAbi.decodeFunctionData("redeemQuote", sale.data).minQuote;
    assert.equal(proceeds, sellFee.gross - sellFee.totalFee);
    assert.equal(await cash.balanceOf(buyer) - beforeCash, proceeds);
    assert(proceeds >= minimum);
    assert.equal(await composite.balanceOf(buyer), initialShares);
    assert.equal(await composite.totalSupply(), initialSupply);
    assert.equal(await composite.closed(), false);
    evidence.nested = { address, children, quotedOnMobile: true, purchased, proceeds, minimum,
      buy: { hash: nestedBuy.hash, quotedFees: buyQuoteFees, own: buyFee.totalFee, child: childBuyFees },
      sell: { hash: nestedSell.hash, quotedFees: sellQuoteFees, own: sellFee.totalFee, child: childSellFees } };
  }
  assert.deepEqual(pageErrors, []);
  evidence.status = "passed";
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  if (page) {
    evidence.body = await page.locator("body").innerText().catch(() => undefined);
    await page.screenshot({ path: path.join(directory, "failure.png"), fullPage: true }).catch(() => undefined);
  }
  throw error;
} finally {
  await browser.close();
  await writeFile(path.join(directory, "result.json"),
    JSON.stringify(evidence, (_, value) => typeof value === "bigint" ? String(value) : value, 2) + "\n");
  rpc.destroy();
}
