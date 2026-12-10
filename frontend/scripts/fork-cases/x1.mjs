import { emptyCatalogPage } from "./catalog-fixture.cjs";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { AbiCoder, Contract, Interface, formatUnits, getAddress, keccak256, parseUnits } from "ethers";
import routerArtifact from "../../../contracts/dist/FusionQuickBuyRouter.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mjs";
import { forkCase } from "./fixture.mjs";
import { erc20 } from "./market-reference.mjs";

const router = new Interface(routerArtifact.abi);
const manager = new Interface(["event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"]);
const token = getAddress(process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc");

await forkCase("X1", "Pause mining, Quick Buy with an existing allowance, reload the document, then mine.",
  "The original swap appears once in activity, moves from pending to confirmed, and updates holdings at or after its receipt block.",
  async qa => {
    const { origin, dir, rpc, app, manifest, result } = qa;
    const tab = await qa.page();
    const spender = getAddress(manifest.quickBuyRouter);
    const { account, calls } = await installWallet(tab, qa, 2, [spender]);
    const trader = await qa.signer(2);
    const shares = new Contract(token, erc20, app);
    const cash = new Contract(manifest.settlementToken, [...erc20, "function allowance(address,address) view returns(uint256)",
      "function approve(address,uint256) returns(bool)"], app);
    const [symbol, decimals, quoteDecimals] = await Promise.all([shares.symbol(), shares.decimals(), cash.decimals()]);
    const input = parseUnits("10", quoteDecimals);
    async function balances(block) {
      const at = { blockTag: block };
      const [sharesRaw, settlementRaw, allowanceRaw] = await Promise.all([
        shares.balanceOf(account, at), cash.balanceOf(account, at), cash.allowance(account, spender, at),
      ]);
      return { block, sharesRaw, settlementRaw, allowanceRaw };
    }
    assert.equal(await rpc.send("anvil_getAutomine", []), true);
    const setup = await cash.connect(trader).approve(spender, input);
    const approval = await setup.wait();
    assert.equal(approval.status, 1);
    result.transactions.push({ action: "fixture allowance", hash: setup.hash, nonce: setup.nonce, from: account,
      to: cash.target, block: approval.blockNumber, blockHash: approval.blockHash, status: approval.status });
    result.before = await balances(approval.blockNumber);
    assert.equal(result.before.allowanceRaw, input);
    assert(result.before.settlementRaw >= input);
    Object.assign(result, { chainId: manifest.chainId, account, token, symbol, shareDecimals: Number(decimals),
      settlement: cash.target, settlementDecimals: Number(quoteDecimals), spender, walletRequests: calls });

    await tab.route("**/api/assets?**", emptyCatalogPage);
    const table = tab.locator("#markets");
    const buy = table.getByRole("button", { name: `Buy ${symbol} · 10`, exact: true });
    const trace = tab.context().tracing;
    await trace.start({ screenshots: true, snapshots: true });
    try {
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await expect(buy).toBeEnabled({ timeout: 60000 });
      await rpc.send("evm_setAutomine", [false]);
      await buy.click();
      const alert = tab.getByRole("article", { name: "Quick Buy " + symbol });
      await expect(alert).toContainText("Awaiting receipt", { timeout: 60000 });
      const hash = await alert.getByLabel("Transaction hash", { exact: true }).innerText();
      const signed = calls.filter(call => call.method === "eth_sendTransaction");
      assert.equal(signed.length, 1);
      assert.equal(signed[0].hash, hash);
      const tx = await app.getTransaction(hash);
      assert(tx && tx.blockNumber === null && tx.from === account && tx.to === spender);
      assert.equal(tx.nonce, signed[0].nonce);
      assert.equal(tx.chainId, BigInt(manifest.chainId));
      const review = router.decodeFunctionData("buy", tx.data);
      assert.equal(review.route.token, token);
      assert.equal(review.input, input);
      assert(review.minimum > 0n);
      assert.equal(await app.getTransactionReceipt(hash), null);
      const swap = { action: "Quick Buy", hash, nonce: tx.nonce, from: tx.from, to: tx.to, signedMinimumRaw: review.minimum };
      result.transactions.push(swap);
      await alert.screenshot({ path: path.join(dir, "submitted.png") });

      await tab.reload({ waitUntil: "domcontentloaded" });
      await table.getByRole("button", { name: /My holdings/i }).click();
      const activity = table.locator("p").filter({ hasText: hash });
      const pending = `quickBuy · ${hash} · pending`;
      const confirmed = `quickBuy · ${hash} · confirmed`;
      await expect(activity).toHaveText([pending], { timeout: 60000 });
      const snapshotBlock = () => activity.evaluate(p => Number(p.closest("[data-live-block]").dataset.liveBlock));
      assert.equal(await snapshotBlock(), approval.blockNumber);
      assert.equal(await app.getTransactionReceipt(hash), null);
      await activity.screenshot({ path: path.join(dir, "reloaded-pending.png") });
      // Observe distinct visible states across DOM updates, including accidental duplicate rows.
      await table.evaluate((table, hash) => {
        const states = [];
        const observe = () => {
          const text = [...table.querySelectorAll("p")].filter(p => p.textContent.includes(hash)).map(p => p.textContent).join("\n");
          if (text !== states.at(-1)) states.push(text);
        };
        observe();
        new MutationObserver(observe).observe(table, { subtree: true, childList: true, characterData: true });
        window.x1ActivityStates = states;
      }, hash);
      await rpc.send("evm_mine", []);
      const receipt = await app.getTransactionReceipt(hash);
      assert.equal(receipt?.status, 1);
      assert.equal(receipt.hash, hash);
      Object.assign(swap, { status: receipt.status, block: receipt.blockNumber, blockHash: receipt.blockHash });
      const poolId = keccak256(AbiCoder.defaultAbiCoder().encode(
        ["address", "address", "uint24", "int24", "address"], [...review.route.key]));
      const filter = { fromBlock: approval.blockNumber + 1, toBlock: receipt.blockNumber };
      const [fills, swaps] = await Promise.all([
        app.getLogs({ ...filter, address: spender, topics: router.encodeFilterTopics("QuickBuy", [account, token]) }),
        app.getLogs({ ...filter, address: manifest.native.poolManager, topics: manager.encodeFilterTopics("Swap", [poolId]) }),
      ]);
      assert.deepEqual(fills.map(log => log.transactionHash), [hash]);
      assert.deepEqual(swaps.map(log => log.transactionHash), [hash]);
      const fill = router.parseLog(fills[0]).args;
      result.after = await balances(receipt.blockNumber);
      assert.equal(result.before.settlementRaw - result.after.settlementRaw, input);
      assert.equal(fill.amountIn, input);
      assert.equal(result.after.sharesRaw - result.before.sharesRaw, fill.received);
      assert(fill.received >= review.minimum);
      assert.equal(result.after.allowanceRaw, result.before.allowanceRaw - input);
      await expect(activity).toHaveText([confirmed], { timeout: 60000 });
      const block = await snapshotBlock();
      assert(block >= receipt.blockNumber);
      const visibleBalance = await shares.balanceOf(account, { blockTag: block });
      const holdings = table.getByRole("button", {
        name: formatUnits(visibleBalance, decimals).replace(/\.0$/, "") + " " + symbol, exact: true,
      });
      await expect(holdings).toBeVisible();
      result.actual = { states: await tab.evaluate(() => window.x1ActivityStates), block, holdings: await holdings.innerText(),
        visibleBalance, poolId, poolSwapIndex: swaps[0].index, routerFillIndex: fills[0].index, received: fill.received };
      assert.deepEqual(result.actual.states, [pending, confirmed]);
      assert.deepEqual(calls.filter(call => /sign|send/i.test(call.method)).map(call => call.hash), [hash]);
      await table.screenshot({ path: path.join(dir, "recovered-holdings.png") });
    } catch (error) {
      await tab.screenshot({ path: path.join(dir, "failure.png"), timeout: 3000 }).catch(() => {});
      throw error;
    } finally {
      await rpc.send("evm_setAutomine", [true]);
      await trace.stop({ path: path.join(dir, "trace.zip") });
    }
  });
