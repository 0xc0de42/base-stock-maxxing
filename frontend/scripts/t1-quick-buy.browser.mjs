import { readFixtureConfig } from "./fork-cases/config.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { AbiCoder, Contract, getAddress, id, Interface, JsonRpcProvider, keccak256 } from "ethers";

// FRONTEND_URL and LOCAL_BASE_RPC_URL must point to the same disposable fork.
// Account #2 needs at least 200 USDC and zero Quick Buy allowance at the start.
const origin = new URL(process.env.FRONTEND_URL);
const walletUrl = new URL(process.env.LOCAL_BASE_RPC_URL);
for (const url of [origin, walletUrl]) {
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.protocol, "http:");
}
const dir = path.resolve(process.env.EVIDENCE_DIR || `qa-evidence/T1-${Date.now()}`);
await mkdir(dir, { recursive: true });
const rpc = new JsonRpcProvider(walletUrl.href, undefined, { cacheTimeout: -1 });
const poolType = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const routeType = `(address token,address paired,uint24 bridgeFee,uint24 legacyFee,bool legacy,${poolType} key)`;
const router = new Interface([
  `function quote(${routeType} route,uint256 input) returns(uint256)`,
  `function buy(${routeType} route,uint256 input,uint256 minimum,uint256 deadline) returns(uint256)`,
  "event QuickBuy(address indexed buyer,address indexed token,uint256 amountIn,uint256 received)",
]);
const erc20 = new Interface([
  "function decimals() view returns(uint8)", "function symbol() view returns(string)",
  "function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
]);
const registry = new Interface([
  "function vaultOf(address) view returns(address)",
  "event PortfolioLaunched(address indexed creator,address indexed vault,address indexed token,bytes32 poolId,uint256 outstandingSupply,uint256 creatorShares,bytes32 venue)",
]);
const spend = 100_000_000n;
const tokenAddress = getAddress(process.env.TEST_MARKET_TOKEN || "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc");
const report = {
  id: "T1", status: "running", revision: process.env.APP_REVISION || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  origin: origin.origin, rpc: walletUrl.origin, token: tokenAddress, amountPerBuyRaw: spend, buys: [], submissions: [],
};
const blockId = ({ number, hash }) => ({ number, hash });
let browser, context, page;
try {
  const { configured, manifest, localWalletRpc } = await readFixtureConfig(origin);
  Object.assign(report, { venue: manifest.venue, factory: manifest.contracts.factory });
  assert(configured);
  assert.equal(new URL(localWalletRpc).href, walletUrl.href);
  assert.equal(manifest.chainId, 31337);
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  await rpc.send("anvil_nodeInfo", []);
  const deployment = await rpc.getBlock(manifest.deploymentBlock);
  const appBlock = await (await fetch(new URL("/api/rpc", origin), {
    method: "POST", headers: { Origin: origin.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["0x" + deployment.number.toString(16), false] }),
  })).json();
  assert.equal(appBlock.result?.hash, deployment.hash, "App and wallet must recognize the same local deployment");
  const spender = getAddress(manifest.quickBuyRouter);
  const usdc = new Contract(manifest.settlementToken, erc20, rpc);
  const token = new Contract(tokenAddress, erc20, rpc);
  const account = (await rpc.getSigner(2)).address;
  const head = await rpc.getBlock("latest");
  const logs = await rpc.getLogs({ address: manifest.contracts.factory, fromBlock: manifest.deploymentBlock, toBlock: head.number,
    topics: registry.encodeFilterTopics("PortfolioLaunched", [null, null, tokenAddress]) });
  assert.equal(logs.length, 1, "Expected one registered market creation for this token");
  const { poolId, vault } = registry.parseLog(logs[0]).args;
  const factory = new Contract(manifest.contracts.factory, registry, rpc);
  assert.equal(await factory.vaultOf(tokenAddress), vault);
  const symbol = await token.symbol();
  const decimals = Number(await usdc.decimals());
  assert.equal(decimals, 6);
  Object.assign(report, { symbol, vault, poolId, account, chainId: 31337, spender, settlement: usdc.target,
    settlementDecimals: decimals, tokenDecimals: Number(await token.decimals()),
    upstream: blockId(await rpc.getBlock(68001374)), deployment: blockId(deployment), fixtureHead: blockId(head) });
  async function balances(blockTag) {
    const at = { blockTag };
    const [usdcRaw, tokenRaw, allowanceRaw] = await Promise.all([
      usdc.balanceOf(account, at), token.balanceOf(account, at), usdc.allowance(account, spender, at),
    ]);
    return { block: blockTag, usdcRaw, tokenRaw, allowanceRaw };
  }
  assert((await balances(head.number)).usdcRaw >= 2n * spend, "Fund Anvil account #2 with at least 200 USDC");
  assert.equal((await balances(head.number)).allowanceRaw, 0n, "Reset the trader allowance to zero before starting T1");
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  page.setDefaultTimeout(60_000);
  let connected = false;
  const quotes = [];
  await page.exposeFunction("testWallet", async ({ method, params = [] }) => {
    if (method === "eth_accounts") return connected ? [account] : [];
    if (method === "eth_requestAccounts") { connected = true; return [account]; }
    if (method === "eth_sendTransaction") {
      const [{ from, to, data, value, nonce, chainId }] = params;
      const request = { method, from, to, data, value: value || "0x0", nonce, chainId };
      report.submissions.push(request);
      assert(connected);
      assert.equal(getAddress(from), account);
      assert([usdc.target, spender].includes(getAddress(to)));
      assert.equal(BigInt(request.value), 0n);
      request.hash = await rpc.send(method, params);
      return request.hash;
    }
    assert(/^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(method), method);
    return rpc.send(method, params);
  });
  await page.addInitScript(() => { window.ethereum = { request: args => window.testWallet(args) }; });
  // Observe the exact block and output returned to the application before it builds calldata.
  await page.route("**/api/rpc", async route => {
    const payload = route.request().postDataJSON();
    const calls = [payload].flat().filter(({ method, params }) => method === "eth_call" &&
      params[0].to?.toLowerCase() === spender.toLowerCase() && params[0].data?.startsWith(router.getFunction("quote").selector));
    if (!calls.length) return route.continue();
    const response = await route.fetch();
    const results = [await response.json()].flat();
    for (const call of calls) {
      const result = results.find(r => r.id === call.id)?.result;
      if (result) quotes.push({ data: call.params[0].data, from: getAddress(call.params[0].from), block: Number(BigInt(call.params[1])),
        expectedRaw: router.decodeFunctionResult("quote", result)[0] });
    }
    await route.fulfill({ response });
  });
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Quick buy\s*10 USDC/i }).first().click();
  const settings = page.getByRole("dialog", { name: "Quick buy", exact: true });
  await settings.getByRole("button", { name: "100", exact: true }).click();
  await settings.getByRole("button", { name: "1%", exact: true }).click();
  await page.getByRole("button", { name: /Quick buy\s*100 USDC/i }).first().click();
  const buy = page.getByRole("button", { name: `Buy ${symbol} · 100`, exact: true }).first();
  for (let n = 1; n <= 2; n++) {
    const leg = { number: n, before: await balances(await rpc.getBlockNumber()) };
    report.buys.push(leg);
    assert.equal(leg.before.allowanceRaw, 0n);
    const start = report.submissions.length, firstQuote = quotes.length;
    await buy.click();
    await expect.poll(() => report.submissions.slice(start).filter(s => s.hash).length, { timeout: 90_000 }).toBe(2);
    const [approval, swap] = report.submissions.slice(start);
    const receipts = await Promise.all([approval, swap].map(async request => {
      const receipt = await rpc.waitForTransaction(request.hash, 1, 30_000);
      const tx = await rpc.getTransaction(request.hash);
      Object.assign(request, { nonce: tx.nonce, chainId: Number(tx.chainId), block: receipt.blockNumber, blockHash: receipt.blockHash, status: receipt.status });
      assert.equal(receipt.status, 1);
      assert.equal(receipt.from, account);
      assert.equal(receipt.to, getAddress(request.to));
      assert.equal(tx.data, request.data);
      return receipt;
    }));
    const [approvalReceipt, swapReceipt] = receipts;
    assert.equal(approvalReceipt.to, usdc.target);
    assert.equal(swapReceipt.to, spender);
    assert.equal(swap.nonce, approval.nonce + 1);
    assert(approval.block < swap.block);
    const [approvedSpender, approvedRaw] = erc20.decodeFunctionData("approve", approval.data);
    assert.equal(approvedSpender, spender);
    assert.equal(approvedRaw, spend);
    leg.atApproval = await balances(approval.block);
    assert.deepEqual(leg.atApproval, { ...leg.before, block: approval.block, allowanceRaw: spend });
    const { route, input, minimum } = router.decodeFunctionData("buy", swap.data);
    assert.equal(route.token, tokenAddress);
    assert.equal(input, spend);
    assert.equal(keccak256(AbiCoder.defaultAbiCoder().encode([poolType], [route.key])), poolId);
    const poolSwaps = swapReceipt.logs.filter(l => l.address === manifest.native.poolManager &&
      l.topics[0] === id("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)") && l.topics[1] === poolId);
    assert.equal(poolSwaps.length, 1, "Expected one swap in the registered pool");
    const quoteData = router.encodeFunctionData("quote", [route, input]);
    const matches = quotes.slice(firstQuote).filter(q => q.from === account && q.data === quoteData);
    assert.equal(matches.length, 2, "Expected a quote before approval and a fresh quote before swap");
    const [initial, fresh] = matches;
    assert(initial.block >= leg.before.block && initial.block < approval.block);
    assert(fresh.block >= approval.block && fresh.block < swap.block);
    leg.quotes = matches.map(q => ({ block: q.block, expectedRaw: q.expectedRaw }));
    const expectedMinimum = (initial.expectedRaw > fresh.expectedRaw ? initial.expectedRaw : fresh.expectedRaw) * 9900n / 10000n;
    assert.equal(minimum, expectedMinimum, "Signed calldata must enforce the reviewed 1% slippage");
    leg.signedMinimumRaw = minimum;
    const fills = swapReceipt.logs.filter(l => l.address === spender && l.topics[0] === router.getEvent("QuickBuy").topicHash);
    assert.equal(fills.length, 1);
    const fill = router.parseLog(fills[0]).args;
    assert.equal(fill.buyer, account);
    assert.equal(fill.token, tokenAddress);
    assert.equal(fill.amountIn, spend);
    leg.after = await balances(swap.block);
    leg.fill = { index: fills[0].index, buyer: fill.buyer, token: fill.token, spentRaw: fill.amountIn, receivedRaw: fill.received };
    leg.approvalHash = approval.hash;
    leg.swapHash = swap.hash;
    assert.equal(leg.before.usdcRaw - leg.after.usdcRaw, spend);
    assert.equal(leg.after.tokenRaw - leg.before.tokenRaw, fill.received);
    assert(fill.received >= minimum);
    assert.equal(leg.after.allowanceRaw, 0n);
    const message = page.getByText(new RegExp(`Bought .*Confirmed in block ${swap.block}\\b`)).first();
    await message.waitFor();
    leg.ui = await message.innerText();
    leg.rowBlock = await buy.locator("xpath=ancestor::li").getAttribute("data-market-block");
    await page.screenshot({ path: path.join(dir, `buy-${n}.png`) });
    assert.equal(report.submissions.length, start + 2);
  }
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.error = String(error?.stack || error);
  if (page && !page.isClosed()) {
    report.ui = (await page.locator('[role="alert"],[role="status"]').allTextContents()).filter(Boolean);
    await page.screenshot({ path: path.join(dir, "failure.png") }).catch(() => {});
  }
  throw error;
} finally {
  await writeFile(path.join(dir, "result.json"), JSON.stringify(report, (_, v) => typeof v === "bigint" ? v.toString() : v, 2) + "\n");
  await browser?.close();
  rpc.destroy();
  console.log(`T1 ${report.status}. Evidence in ${dir}`);
}
