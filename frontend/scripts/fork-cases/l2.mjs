import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { BrowserProvider, Contract, Interface, getAddress } from "ethers";
import factoryArtifact from "../../../contracts/dist/FusionClankerFactory.json" with { type: "json" };
import vaultArtifact from "../../../contracts/dist/FusionVault.json" with { type: "json" };
import { forkCase } from "./fixture.mjs";
import { launchFixture } from "./launch.mjs";
import { installWallet } from "./browser-wallet.mjs";

const symbol = "L2USDC";
const name = "L2 USDC funded pair";
const erc = new Interface(["function balanceOf(address) view returns(uint256)", "function decimals() view returns(uint8)",
  "function approve(address,uint256) returns(bool)", "event Transfer(address indexed from,address indexed to,uint256 value)"]);
const managerAbi = new Interface(["event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"]);
const keyOf = key => ({ currency0: getAddress(key.currency0), currency1: getAddress(key.currency1),
  fee: Number(key.fee), tickSpacing: Number(key.tickSpacing), hooks: getAddress(key.hooks) });
const sum = values => values.reduce((total, value) => total + value, 0n);

await forkCase("L2", "Launch a two-constituent basket from USDC using the reviewed exact-output routes and reserve purchase.",
  "Wallet USDC spend reconciles to basket purchases and reserve funding within the signed ceiling, native gas and launch fees reconcile, and Discover lists the registered market once.",
  async qa => {
    const { manifest, rpc, app, result, lib, origin, dir } = qa;
    const { factory, executor, adapter } = manifest.contracts;
    const manager = getAddress(manifest.native.poolManager);
    const cash = new Contract(manifest.settlementToken, erc, app);
    const registry = new Contract(factory, factoryArtifact.abi, app);
    const tab = await qa.page();
    const wallet = await installWallet(tab, qa, 2, [cash.target, factory]);
    const creator = wallet.account;
    const browserWallet = new BrowserProvider({ request: args => tab.evaluate(args => window.ethereum.request(args), args) }, undefined, { cacheTimeout: -1 });
    const backend = new lib.LiveBackend(manifest, rpc, () => browserWallet.getSigner(creator), qa.backend(2).venue);
    const market = tab.locator("#markets").getByRole("button", { name: "Open " + symbol, exact: true });
    const live = tab.locator("[data-live-block]");
    async function balances(block) {
      const [usdcRaw, nativeWei, factoryUsdcRaw] = await Promise.all([cash.balanceOf(creator, { blockTag: block }),
        app.getBalance(creator, block), cash.balanceOf(factory, { blockTag: block })]);
      return { block, usdcRaw, nativeWei, factoryUsdcRaw };
    }
    try {
      result.account = creator;
      result.before = await balances(await rpc.getBlockNumber());
      result.settlement = { address: cash.target, decimals: Number(await cash.decimals()) };
      assert.equal(result.settlement.decimals, 6);
      let catalog = [];
      await tab.route("**/api/assets?**", route => route.fulfill({ json: { assets: catalog, nextCursor: null, incomplete: false } }));
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await expect(live).toHaveAttribute("data-live-block", String(result.before.block), { timeout: 60000 });
      await expect(market).toHaveCount(0);
      const { launch, review } = await launchFixture({ ...qa, backend: () => backend }, { form: { name, symbol } });
      const reviewed = registry.interface.decodeFunctionData("createVaultWithQuote", review.plan.transaction.data);
      const { b: basket, c: config, maxQuote } = reviewed;
      const token = launch.createdToken, vault = new Contract(launch.createdVault, vaultArtifact.abi, app);
      const at = { blockTag: launch.blockNumber };
      const requests = wallet.calls.filter(entry => entry.method === "eth_sendTransaction");
      assert.deepEqual(requests.map(r => r.destination), [cash.target, factory]);
      assert.equal(requests[1].calldata, review.plan.transaction.data);
      assert.equal(requests[1].hash, launch.hash);
      assert.equal(requests[0].calldata, erc.encodeFunctionData("approve", [factory, maxQuote]));
      assert.equal(maxQuote, review.basketCap + review.draft.quoteBudget);
      assert.equal(config.quoteBudget, review.draft.quoteBudget);
      assert.equal(config.symbol, symbol);
      assert.equal(config.name, name);
      assert.equal(review.rows.length, 2);
      assert.deepEqual([...basket.assets], review.rows.map(row => row.address));
      assert.deepEqual([...basket.amounts], review.rows.map(row => row.amount));
      result.review = { block: review.plan.binding.block, pricingBlock: review.block, symbol, name, simulation: review.plan.simulation,
        maxQuoteRaw: maxQuote, basketCapRaw: review.basketCap, reserveBudgetRaw: config.quoteBudget, valueWei: review.plan.transaction.value };
      result.progress = result.transactions;
      result.transactions = requests;
      for (const request of requests) {
        const [tx, receipt] = await Promise.all([app.getTransaction(request.hash), app.getTransactionReceipt(request.hash)]);
        assert.equal(receipt?.status, 1);
        assert.equal(tx.from, creator);
        assert.equal(tx.to, request.destination);
        assert.equal(tx.data, request.calldata);
        assert.equal(tx.nonce, request.nonce);
        assert.equal(tx.chainId, BigInt(manifest.chainId));
        Object.assign(request, { block: receipt.blockNumber, blockHash: receipt.blockHash, status: receipt.status,
          gasUsed: receipt.gasUsed, gasPriceWei: receipt.gasPrice, gasFeeWei: receipt.fee, nativeValueWei: tx.value });
      }
      const receipt = await app.getTransactionReceipt(launch.hash);
      result.after = await balances(launch.blockNumber);
      const launched = receipt.logs.filter(log => log.address === factory && log.topics[0] === registry.interface.getEvent("PortfolioLaunched").topicHash);
      assert.equal(launched.length, 1);
      const registration = registry.interface.parseLog(launched[0]).args;
      assert.equal(registration.creator, creator);
      assert.equal(registration.token, token);
      assert.equal(registration.vault, vault.target);
      assert.equal(await registry.vaultOf(token, at), vault.target);
      assert.deepEqual([...(await vault.constituents(at))], [...basket.assets]);
      result.market = { token, vault: vault.target, poolId: registration.poolId, creatorShares: registration.creatorShares,
        registryLogIndex: launched[0].index };
      const transfers = receipt.logs.filter(log => log.address === cash.target && log.topics[0] === erc.getEvent("Transfer").topicHash)
        .map(log => ({ index: log.index, ...erc.parseLog(log).args.toObject() }));
      const moved = (from, to) => sum(transfers.filter(t => t.from === from && t.to === to).map(t => t.value));
      const swaps = receipt.logs.filter(log => log.address === manager && log.topics[0] === managerAbi.getEvent("Swap").topicHash)
        .map(log => ({ index: log.index, ...managerAbi.parseLog(log).args.toObject() }));
      result.usdcTransfers = transfers;
      result.poolSwaps = swaps;
      const paidToManager = transfers.filter(t => t.from === factory && t.to === manager);
      assert.equal(paidToManager.length, basket.assets.length);
      result.constituents = [];
      for (const [i, asset] of basket.assets.entries()) {
        const route = basket.routes[i].map(keyOf);
        assert(route.length > 0);
        assert.deepEqual(route, review.rows[i].executionRoute.map(keyOf));
        assert.deepEqual(route, (await vault.route(asset, at)).map(keyOf));
        let currency = cash.target;
        for (const hop of route) {
          assert([hop.currency0, hop.currency1].includes(currency));
          currency = currency === hop.currency0 ? hop.currency1 : hop.currency0;
          const matches = swaps.filter(s => s.sender === executor && s.id === lib.poolIdOf(hop));
          assert.equal(matches.length, 1);
        }
        assert.equal(currency, asset);
        const constituent = new Contract(asset, erc, app);
        const [beforeRaw, actualRaw, recordedRaw, decimals] = await Promise.all([constituent.balanceOf(vault.target, { blockTag: result.before.block }),
          constituent.balanceOf(vault.target, at), vault.collateralBalance(asset, at), constituent.decimals(at)]);
        const vaultTransfers = receipt.logs.filter(log => log.address === asset && log.topics[0] === erc.getEvent("Transfer").topicHash)
          .map(log => erc.parseLog(log).args).filter(t => t.to === vault.target && t.from === manager);
        assert.equal(vaultTransfers.length, 1);
        assert.equal(vaultTransfers[0].value, basket.amounts[i]);
        assert.equal(actualRaw - beforeRaw, basket.amounts[i]);
        assert.equal(recordedRaw, basket.amounts[i]);
        const firstSwap = swaps.find(s => s.sender === executor && s.id === lib.poolIdOf(route[0]));
        const poolInputRaw = -(route[0].currency0 === cash.target ? firstSwap.amount0 : firstSwap.amount1);
        const paidRaw = paidToManager[i].value;
        assert(poolInputRaw > 0n && paidRaw >= poolInputRaw);
        result.constituents.push({ asset, decimals: Number(decimals), reviewedRaw: basket.amounts[i], beforeRaw, actualRaw, recordedRaw,
          route, paidRaw, poolInputRaw, inputHookFeeRaw: paidRaw - poolInputRaw, lpFeePips: firstSwap.fee });
      }
      const basketSpendRaw = moved(factory, manager), launchFundingRaw = moved(factory, adapter) - moved(adapter, factory);
      const refundRaw = moved(factory, creator), spentRaw = result.before.usdcRaw - result.after.usdcRaw;
      assert.equal(moved(creator, factory), maxQuote);
      assert.equal(result.before.factoryUsdcRaw, result.after.factoryUsdcRaw);
      assert(launchFundingRaw > 0n && launchFundingRaw <= config.quoteBudget);
      assert(basketSpendRaw > 0n && basketSpendRaw <= review.basketCap);
      assert.equal(spentRaw, basketSpendRaw + launchFundingRaw);
      assert.equal(spentRaw, maxQuote - refundRaw);
      const [reserveSwap] = swaps.filter(s => s.id === registration.poolId);
      assert(reserveSwap);
      const reserveKey = keyOf(await vault.pool(at));
      const reservePoolInputRaw = -(reserveKey.currency0 === cash.target ? reserveSwap.amount0 : reserveSwap.amount1);
      assert(reservePoolInputRaw > 0n && reservePoolInputRaw <= launchFundingRaw);
      const gasWei = sum(requests.map(r => r.gasFeeWei));
      const nativeLaunchFeeWei = await new Contract(manifest.native.factory, ["function nativeLaunchFee() view returns(uint256)"], app).nativeLaunchFee(at);
      assert.equal(requests[0].nativeValueWei, 0n);
      assert.equal(requests[1].nativeValueWei, review.plan.transaction.value);
      assert.equal(requests[1].nativeValueWei, nativeLaunchFeeWei);
      assert.equal(result.before.nativeWei - result.after.nativeWei, gasWei + nativeLaunchFeeWei);
      result.actual = { spentRaw, basketSpendRaw, launchFundingRaw, refundRaw, reservePoolInputRaw,
        reserveInputFeeRaw: launchFundingRaw - reservePoolInputRaw, reserveLpFeePips: reserveSwap.fee, gasWei, nativeLaunchFeeWei };

      // Include the locally launched token in both discovery sources. The other catalog
      // row confirms the browser has merged the feed before checking the new market count.
      const catalogEntry = { token, name, symbol, factory: manifest.native.factory, version: "v5",
        poolId: registration.poolId, txHash: launch.hash, quote: cash.target };
      const control = review.rows[0].token;
      catalog = [catalogEntry, { token: control.address, name: control.name, symbol: control.symbol, version: "v5", factory: manifest.native.factory }];
      await tab.reload({ waitUntil: "domcontentloaded" });
      await expect(tab.locator("#markets").getByRole("button", { name: "Open " + control.symbol, exact: true })).toBeVisible({ timeout: 60000 });
      await expect(market).toHaveCount(1, { timeout: 60000 });
      const row = market.locator("xpath=ancestor::li");
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await expect(live).toHaveAttribute("data-live-block", String(launch.blockNumber));
      result.discovery = { catalogCandidate: catalogEntry, catalogControl: control.address, before: 0, count: await market.count(), snapshotBlock: Number(await live.getAttribute("data-live-block")), text: await row.innerText() };
      await row.screenshot({ path: path.join(dir, "discovery.png") });
      await market.click();
      await expect(tab.getByText(token, { exact: true })).toBeVisible();
      await expect(tab.getByText(vault.target, { exact: true })).toBeVisible();
      await tab.screenshot({ path: path.join(dir, "market-detail.png") });
    } catch (error) {
      result.browserText = (await tab.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(-5000);
      await tab.screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 }).catch(() => {});
      throw error;
    } finally {
      browserWallet.destroy();
    }
  });
