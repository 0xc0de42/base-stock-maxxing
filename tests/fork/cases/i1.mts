import { present } from "../../../scripts/lib/values.cts";
import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Addressable, Contract, getAddress, parseUnits } from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { erc20 } from "./market-reference.mts";

const tokenAbi = [
  ...erc20,
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256)",
];
const marketToken = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);
const input = "0.123456789012345678";

await forkCase(
  "I1",
  "Mint a measured quantity in kind on market detail and redeem exactly those shares.",
  "Each leg matches its signed basket preview and proportional rounding. Inventory, outstanding and wallet shares return to baseline and each raw unit of dust reconciles.",
  async (qa) => {
    const { origin, dir, manifest, app, result } = qa;
    const factory = new Contract(
      manifest.contracts.factory,
      ["function vaultOf(address) view returns(address)"],
      app,
    );
    const vault = new Contract(
      await factory.vaultOf(marketToken),
      vaultAbi,
      app,
    );
    assert.equal(await vault.token(), marketToken);
    const shares = new Contract(marketToken, tokenAbi, app);
    const addresses = [...(await vault.constituents())];
    const assets = addresses.map(
      (address) => new Contract(address, tokenAbi, app),
    );
    const [symbol, shareDecimals, metadata] = await Promise.all([
      shares.symbol(),
      shares.decimals(),
      Promise.all(
        assets.map(async (asset) => ({
          address: asset.target,
          symbol: await asset.symbol(),
          decimals: Number(await asset.decimals()),
        })),
      ),
    ]);
    const quantity = parseUnits(input, shareDecimals);
    const tab = await qa.page();
    const { account, calls } = await installWallet(
      tab,
      qa,
      2,
      [marketToken, vault.target, ...addresses],
      { connected: false },
    );
    Object.assign(result, {
      account,
      chainId: manifest.chainId,
      vault: vault.target,
      token: marketToken,
      symbol,
      shareDecimals: Number(shareDecimals),
      sharesRaw: quantity,
      constituents: metadata,
      legs: [],
    });

    // A USDC-funded creator can hold shares without holding the basket.
    // Redeem twice the test quantity to cover the deposit's upward rounding.
    const needed = await vault.previewDeposit(quantity);
    const balances = await Promise.all(
      assets.map((asset) => asset.balanceOf(account)),
    );
    if (needed.some((amount: bigint, i: number) => amount > balances[i])) {
      const signer = await qa.signer(2);
      const fundingShares = quantity * 2n;
      assert((await shares.balanceOf(account)) >= fundingShares);
      const limit = Array.from(await vault.previewRedeem(fundingShares));
      const deadline = (await qa.rpc.getBlock("latest"))!.timestamp + 600;
      const approval = await (
        await shares.connect(signer).getFunction("approve")(
          vault.target,
          fundingShares,
        )
      ).wait();
      const redeemed = await (
        await vault.connect(signer).getFunction("redeemInKind")(
          fundingShares,
          limit,
          0n,
          deadline,
        )
      ).wait();
      assert.equal(approval.status, 1);
      assert.equal(redeemed.status, 1);
      const evidenceFunding = (result.funding = {
        approval: approval.hash,
        redemption: redeemed.hash,
        fundingShares,
        amounts: limit,
      });
    }

    async function state(block: number) {
      const at = { blockTag: block };
      const [
        header,
        outstanding,
        inventory,
        fixedSupply,
        walletShares,
        collateral,
      ] = await Promise.all([
        app.getBlock(block),
        vault.outstandingSupply(at),
        vault.inventory(at),
        shares.totalSupply(at),
        shares.balanceOf(account, at),
        Promise.all(
          assets.map(async (asset) => {
            const [recorded, actual, wallet] = await Promise.all([
              vault.collateralBalance(asset.target, at),
              asset.balanceOf(vault.target, at),
              asset.balanceOf(account, at),
            ]);
            return { address: asset.target, recorded, actual, wallet };
          }),
        ),
      ]);
      assert.equal(inventory + outstanding, fixedSupply);
      return {
        block,
        hash: header!.hash,
        outstanding,
        inventory,
        fixedSupply,
        walletShares,
        collateral,
      };
    }

    const panel = tab
      .locator("section")
      .filter({
        has: tab.getByRole("heading", { name: "Basket and pool", exact: true }),
      })
      .last();
    const review = panel.locator("section").filter({
      has: tab.getByRole("heading", {
        name: "Review transaction",
        exact: true,
      }),
    });
    const button = (name: string) =>
      panel.getByRole("button", { name, exact: true });

    async function exercise(deposit: boolean) {
      const kind = deposit ? "depositInKind" : "redeemInKind";
      const start = calls.length;
      const leg: {
        kind: string;
        before?: {
          block: number;
          hash: string | null;
          outstanding: bigint;
          inventory: bigint;
          fixedSupply: bigint;
          walletShares: bigint;
          collateral: {
            address: string | Addressable;
            recorded: bigint;
            actual: bigint;
            wallet: bigint;
          }[];
        };
        review?: {
          block: number;
          displayed: unknown[];
          preview: bigint[];
          rounded: bigint[];
          strategyBuckets: unknown[];
          limits: unknown[];
          quoteLimit: bigint;
          deadline: unknown;
          calldata: unknown;
        };
        ui?: { receipt: string; snapshotBlock: number };
        event?: {
          name: string;
          index: number;
          amounts: unknown[];
          shares: bigint;
          holder: string;
        };
        after?: {
          block: number;
          hash: string | null;
          outstanding: bigint;
          inventory: bigint;
          fixedSupply: bigint;
          walletShares: bigint;
          collateral: {
            address: string | Addressable;
            recorded: bigint;
            actual: bigint;
            wallet: bigint;
          }[];
        };
      } = { kind };
      arrayValue(recordValue(result).legs).push(leg);
      await panel.getByLabel("Basket or pool action").selectOption(kind);
      await panel
        .getByLabel(deposit ? /Shares to mint/ : /Shares to redeem/)
        .fill(input);
      await button("Prepare review").click();
      await expect(review).toBeVisible();
      if (await button("Approve bounded amounts").count())
        await button("Approve bounded amounts").click();
      await expect(button("Confirm transaction")).toBeEnabled({
        timeout: 60000,
      });
      const reviewText = await review.innerText();
      const block = Number(
        reviewText.match(/Block ([\d,]+) ·/)![1].replaceAll(",", ""),
      );
      const at = { blockTag: block };
      leg.before = await state(block);
      const [amounts, cash, displayed] = await Promise.all([
        deposit
          ? vault.previewDeposit(quantity, at)
          : vault.previewRedeem(quantity, at),
        vault.previewStrategyCash(quantity, deposit, at),
        review
          .locator("li > span[title]")
          .evaluateAll((nodes) =>
            nodes.map((span) => (span as HTMLElement).title),
          ),
      ]);
      const preview = [...amounts];
      const rounded = leg.before.collateral.map(({ recorded }) => {
        const numerator = recorded * quantity;
        return (
          (numerator + (deposit ? leg.before!.outstanding - 1n : 0n)) /
          leg.before!.outstanding
        );
      });
      assert.deepEqual(preview, rounded);
      assert.deepEqual(displayed.map(BigInt), preview);
      // Both strategy buckets are empty on this fixture, isolating constituent transfers.
      assert.deepEqual([...cash], [0n, 0n]);
      await review.getByText("Contract call details", { exact: true }).click();
      const details = JSON.parse(await review.locator("pre").innerText());
      assert.equal(details.from, account);
      assert.equal(getAddress(details.to), vault.target);
      assert.equal(details.chainId, manifest.chainId);
      const [reviewShares, limits, quoteLimit, deadline] =
        vault.interface.decodeFunctionData(kind, details.data);
      assert.equal(reviewShares, quantity);
      assert.deepEqual([...limits], preview);
      const quoteIndex = addresses.indexOf(
        getAddress(manifest.settlementToken),
      );
      assert.equal(
        quoteLimit,
        !deposit && quoteIndex >= 0 ? preview[quoteIndex] : 0n,
      );
      leg.review = {
        block,
        displayed,
        preview,
        rounded,
        strategyBuckets: [...cash],
        limits: [...limits],
        quoteLimit,
        deadline,
        calldata: details.data,
      };
      await review.screenshot({ path: path.join(dir, kind + "-review.png") });
      await button("Confirm transaction").click();
      const confirmed = panel.getByText(/Transaction confirmed in block/);
      await expect(confirmed).toBeVisible({ timeout: 90000 });
      const writes = calls
        .slice(start)
        .filter((call) => call.method === "eth_sendTransaction");
      const actions = writes.filter(
        (call) => call.destination === vault.target,
      );
      assert.equal(actions.length, 1);
      assert.equal(actions[0].calldata, details.data);
      for (const call of writes) {
        const [tx, receipt] = await Promise.all([
          app.getTransaction(present(call.hash)),
          app.getTransactionReceipt(present(call.hash)),
        ]);
        assert.equal(receipt?.status, 1);
        assert.equal(tx!.nonce, call.nonce);
        assert.equal(tx!.from, account);
        assert.equal(tx!.to, call.destination);
        assert.equal(Number(tx!.chainId), manifest.chainId);
        assert.equal(tx!.data, call.calldata);
        assert.equal(tx!.value, 0n);
        const approval = tx!.to !== vault.target;
        if (approval) {
          const [spender, amount] = shares.interface.decodeFunctionData(
            "approve",
            tx!.data,
          );
          assert.equal(spender, vault.target);
          assert.equal(
            amount,
            deposit ? preview[addresses.indexOf(tx!.to)] : quantity,
          );
          if (!deposit) assert.equal(tx!.to, marketToken);
        }
        result.transactions.push({
          ...call,
          action: approval ? "Approval for " + kind : kind,
          block: receipt.blockNumber,
          blockHash: receipt.blockHash,
          status: receipt.status,
          gasFeeWei: receipt.fee,
        });
      }
      const receipt = await app.getTransactionReceipt(present(actions[0].hash));
      await expect(confirmed).toContainText(receipt!.hash);
      const liveBlock = tab.locator("[data-live-block]");
      await expect
        .poll(
          async () => Number(await liveBlock.getAttribute("data-live-block")),
          { timeout: 60000 },
        )
        .toBeGreaterThanOrEqual(receipt!.blockNumber);
      leg.ui = {
        receipt: await confirmed.innerText(),
        snapshotBlock: Number(await liveBlock.getAttribute("data-live-block")),
      };
      const eventName = deposit ? "DepositedInKind" : "RedeemedInKind";
      const events = receipt!.logs.filter(
        (log: { address: string | Addressable; topics: readonly string[] }) =>
          log.address === vault.target &&
          log.topics[0] === vault.interface.getEvent(eventName)!.topicHash,
      );
      assert.equal(events.length, 1);
      const event = vault.interface.parseLog(events[0])!.args;
      assert.equal(event.holder, account);
      assert.equal(event.shares, quantity);
      assert.deepEqual([...event.amounts], preview);
      assert.equal(event.strategyQuote, 0n);
      leg.event = {
        name: eventName,
        index: events[0].index,
        amounts: [...event.amounts],
        shares: event.shares,
        holder: event.holder,
      };
      leg.after = await state(receipt!.blockNumber);
      assert.equal(leg.after.hash, receipt!.blockHash);
      const direction = deposit ? 1n : -1n;
      assert.equal(
        leg.after.outstanding - leg.before.outstanding,
        direction * quantity,
      );
      assert.equal(
        leg.before.inventory - leg.after.inventory,
        direction * quantity,
      );
      assert.equal(
        leg.after.walletShares - leg.before.walletShares,
        direction * quantity,
      );
      assert.equal(leg.after.fixedSupply, leg.before.fixedSupply);
      for (const [i, prior] of leg.before.collateral.entries()) {
        const after: Awaited<ReturnType<typeof state>>["collateral"][number] =
          leg.after.collateral[i];
        const delta: bigint = direction * preview[i];
        assert.equal(after.recorded - prior.recorded, delta);
        assert.equal(after.actual - prior.actual, delta);
        assert.equal(prior.wallet - after.wallet, delta);
      }
      await panel.screenshot({ path: path.join(dir, kind + "-confirmed.png") });
      return leg;
    }

    try {
      await tab.route("**/api/assets?**", emptyCatalogPage);
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .getByRole("button", { name: "Open " + symbol, exact: true })
        .first()
        .click();
      await tab
        .getByText("Basket, pool and revenue actions", { exact: true })
        .click();
      const mint = await exercise(true);
      const redemption = await exercise(false);
      for (const key of [
        "inventory",
        "outstanding",
        "walletShares",
        "fixedSupply",
      ] as const) {
        assert.equal(redemption.before![key], mint.after![key]);
        assert.equal(redemption.after![key], mint.before![key]);
      }
      assert.deepEqual(redemption.before!.collateral, mint.after!.collateral);
      result.dust = mint.before!.collateral.map((baseline, i) => {
        const after = redemption.after!.collateral[i];
        const retained =
          mint.review!.preview[i] - redemption.review!.preview[i];
        assert(retained === 0n || retained === 1n);
        assert.equal(after.actual - baseline.actual, retained);
        assert.equal(after.recorded - baseline.recorded, retained);
        assert.equal(baseline.wallet - after.wallet, retained);
        return {
          ...metadata[i],
          deposited: mint.review!.preview[i],
          redeemed: redemption.review!.preview[i],
          retained,
        };
      });
      assert(
        arrayValue(result.dust).some(
          (asset) => recordValue(asset).retained === 1n,
        ),
        "Choose a measured quantity that exercises raw-unit dust.",
      );
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 5000 })
          .catch(() => "")
      ).slice(-6000);
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);
