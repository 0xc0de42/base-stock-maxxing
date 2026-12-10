import { bigintValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  Addressable,
  Contract,
  Interface,
  Numeric,
  TransactionReceipt,
  formatUnits,
  getAddress,
  id,
  parseUnits,
} from "ethers";
import routerArtifact from "../../../contracts/dist/FusionUsdtRouter.json" with { type: "json" };
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import route from "../../../frontend/config/base-usdt-route.json" with { type: "json" };
import { forkCase } from "./fixture.mts";
import { installWallet } from "./browser-wallet.mts";
import { launchFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

const erc = new Interface([
  ...erc20,
  "function transfer(address,uint256)",
  "function approve(address,uint256)",
  "function allowance(address,address) view returns(uint256)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)",
]);
const donor = getAddress("0xd92E0767473D1E3FF11Ac036f2b1DB90aD0aE55F"); // Pinned WETH/USDT pool in usdt-router-fork.js
const symbol = "I2USDT";
const shareText = "250000";
const budget = parseUnits("1", 6),
  cap = parseUnits("2", 6);

function eventArgs(
  receipt: TransactionReceipt,
  contract: Contract,
  name: string,
) {
  const events = receipt.logs.filter(
    (log) =>
      log.address === contract.target &&
      log.topics[0] === contract.interface.getEvent(name)!.topicHash,
  );
  assert.equal(events.length, 1, name);
  return contract.interface.parseLog(events[0])!.args;
}

await forkCase(
  "I2",
  "Deposit USDT for exact shares from a noncreator wallet, then redeem the same shares to USDT.",
  "Both funded reviews settle within their signed limits and match the wallet, inventory and rounded collateral deltas in their execution receipts.",
  async (qa) => {
    const { app, rpc, manifest, result, origin, dir } = qa;
    const { launch, creator } = await launchFixture(qa, {
      form: {
        name: "I2 USDT round trip",
        symbol,
        seed: "999000000",
        nav: "0.00000001",
        ...(qa.deployments.length > 1 && {
          picks: [
            {
              asset: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC",
              weight: "99",
            },
            {
              asset: "0x7da8dE695e6fC0A8e53e764108f613896912E9B2",
              weight: "1",
            },
          ],
        }),
      },
    });
    const vault = new Contract(present(launch.createdVault), vaultAbi, app);
    const share = new Contract(present(launch.createdToken), erc, app);
    const usdt = new Contract(getAddress(route.usdt), erc, app);
    const usdc = new Contract(getAddress(route.usdc), erc, app);
    const router = new Contract(
      getAddress(present(manifest.usdtRouter)),
      routerArtifact.abi,
      app,
    );
    const assets = (await vault.constituents()).map(
      (address: string | Addressable) => new Contract(address, erc, app),
    );
    const shareDecimals = Number(await share.decimals());
    const shares = parseUnits(shareText, shareDecimals);
    const tab = await qa.page();
    const { account, calls } = await installWallet(tab, qa, 3, [
      usdt.target,
      share.target,
      router.target,
    ]);
    assert.equal(await vault.creator(), creator);
    assert.notEqual(account, creator);
    assert((await vault.inventory()) >= shares);
    assert.equal(await usdt.decimals(), 6n);
    assert.equal(await usdc.decimals(), 6n);
    Object.assign(result, {
      account,
      chainId: manifest.chainId,
      creator,
      vault: vault.target,
      share: share.target,
      shareDecimals,
      usdt: usdt.target,
      usdc: usdc.target,
      stablecoinDecimals: 6,
      router: router.target,
      stablePool: route.pool,
      assets: await Promise.all(
        assets.map(async (asset) => ({
          address: asset.target,
          decimals: Number(await asset.decimals()),
        })),
      ),
      legs: [],
    });

    const fund = await usdt.balanceOf(account);
    if (fund < cap) {
      assert((await usdt.balanceOf(donor)) >= cap - fund);
      await rpc.send("anvil_setBalance", [donor, "0xde0b6b3a7640000"]);
      await rpc.send("anvil_impersonateAccount", [donor]);
      try {
        const hash = await rpc.send("eth_sendTransaction", [
          {
            from: donor,
            to: usdt.target,
            data: erc.encodeFunctionData("transfer", [account, cap - fund]),
          },
        ]);
        const receipt = await rpc.waitForTransaction(hash, 1, 30000);
        assert.equal(receipt?.status, 1);
        assert.equal(await usdt.balanceOf(account), cap);
        const evidenceFunding = (result.funding = {
          donor,
          fromBalance: fund,
          fundedRaw: cap - fund,
          hash,
          block: receipt.blockNumber,
          status: receipt.status,
        });
      } finally {
        await rpc.send("anvil_stopImpersonatingAccount", [donor]);
      }
    }

    async function state(blockTag: number) {
      const at = { blockTag };
      const [
        walletUsdt,
        walletShares,
        outstanding,
        inventory,
        routerBalances,
        collateral,
      ] = await Promise.all([
        usdt.balanceOf(account, at),
        share.balanceOf(account, at),
        vault.outstandingSupply(at),
        vault.inventory(at),
        Promise.all(
          [usdt, usdc, share].map((c) => c.balanceOf(router.target, at)),
        ),
        Promise.all(
          assets.map(async (c) => {
            const [accounted, actual] = await Promise.all([
              vault.collateralBalance(c.target, at),
              c.balanceOf(vault.target, at),
            ]);
            return { token: c.target, accounted, actual };
          }),
        ),
      ]);
      return {
        walletUsdt,
        walletShares,
        outstanding,
        inventory,
        routerBalances,
        collateral,
      };
    }
    const signing = () =>
      calls.filter((c) => /sendTransaction|sign|sendCalls/i.test(c.method));
    async function record(action: string, target: string | Addressable) {
      const request = signing().at(-1);
      assert.equal(request!.method, "eth_sendTransaction");
      assert.equal(request!.destination, target);
      const [tx, receipt] = await Promise.all([
        app.getTransaction(present(request!.hash)),
        app.getTransactionReceipt(present(request!.hash)),
      ]);
      assert.equal(receipt?.status, 1);
      assert.equal(receipt.to, target);
      assert.equal(tx!.from, account);
      assert.equal(tx!.chainId, BigInt(manifest.chainId));
      assert.equal(tx!.nonce, request!.nonce);
      assert.equal(tx!.data, request!.calldata);
      assert.equal(tx!.value, 0n);
      result.transactions.push({
        ...request,
        action,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        status: receipt.status,
        gasFeeWei: receipt.fee,
      });
      return receipt;
    }

    const panel = tab
      .locator("section")
      .filter({
        has: tab.getByRole("heading", {
          name: "USDT deposit and withdrawal",
          exact: true,
        }),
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
    const uiAmount = async (
      pattern: RegExp,
      decimals: string | Numeric | undefined,
    ) => {
      const line = await review.getByText(pattern).innerText();
      return parseUnits(line.match(/· ([\d.]+) /)![1], decimals);
    };
    const errors: unknown = [];
    tab.on("pageerror", (e) => arrayValue(errors).push(e.message));

    async function execute(deposit: boolean) {
      const kind = deposit ? "depositUsdt" : "redeemUsdt";
      const input = deposit ? usdt : share;
      const allowance = deposit ? cap : shares;
      const first = signing().length;
      assert.equal(await input.allowance(account, router.target), 0n);
      await panel
        .getByLabel("USDT action")
        .selectOption(deposit ? "deposit" : "withdraw");
      await panel
        .getByLabel(deposit ? "Shares to mint" : "Shares to redeem")
        .fill(shareText);
      if (deposit) {
        await panel
          .getByLabel("Basket purchase budget")
          .fill(formatUnits(budget, 6));
        await panel.getByLabel("Maximum gross input").fill(formatUnits(cap, 6));
      } else {
        await panel.getByLabel("Withdrawal slippage").fill("1");
      }
      await button("Prepare review").click();
      await expect(button("Approve bounded amounts")).toBeEnabled({
        timeout: 60000,
      });
      await expect(button("Confirm transaction")).toBeDisabled();
      await button("Approve bounded amounts").click();
      await expect(button("Confirm transaction")).toBeEnabled({
        timeout: 60000,
      });
      assert.equal(signing().length, first + 1);
      const approval = await record(kind + " approval", input.target);
      assert.deepEqual(
        [
          ...erc.decodeFunctionData(
            "approve",
            present(signing().at(-1)!.calldata),
          ),
        ],
        [router.target, allowance],
      );
      assert.deepEqual(
        [...eventArgs(approval, input, "Approval")],
        [account, router.target, allowance],
      );
      assert.equal(
        await input.allowance(account, router.target, {
          blockTag: approval.blockNumber,
        }),
        allowance,
      );

      const block = Number(
        (await review.innerText())
          .match(/Block ([\d,]+) ·/)![1]
          .replaceAll(",", ""),
      );
      assert.equal(block, approval.blockNumber);
      const details = JSON.parse(
        present(await review.locator("pre").textContent()),
      );
      assert.equal(details.from, account);
      assert.equal(getAddress(details.to), router.target);
      const args = router.interface.decodeFunctionData(kind, details.data);
      assert.equal(args.vault, vault.target);
      assert.equal(args.shares, shares);
      assert.equal(
        await uiAmount(/^Shares to (?:mint|redeem) ·/, shareDecimals),
        shares,
      );
      const simulated = await app.call({
        from: account,
        to: router.target,
        data: details.data,
        blockTag: block,
      });
      const [expectedUsdt] = router.interface.decodeFunctionResult(
        kind,
        simulated,
      );
      assert.equal(
        await uiAmount(/^Simulated (?:net spend|proceeds) ·/, 6),
        expectedUsdt,
      );
      assert(expectedUsdt > 0n);
      if (deposit) {
        assert.equal(args.quoteBudget, budget);
        assert.equal(args.maxUsdt, cap);
        assert.equal(await uiAmount(/^Basket purchase budget ·/, 6), budget);
        assert.equal(await uiAmount(/^Maximum gross input ·/, 6), cap);
      } else {
        assert.equal(args.minUsdt, (expectedUsdt * 99n) / 100n);
        assert(args.minUsdt > 0n);
        assert.equal(await uiAmount(/^Minimum received ·/, 6), args.minUsdt);
      }
      const before = await state(block);
      const preview = [
        ...(await vault[deposit ? "previewDeposit" : "previewRedeem"](shares, {
          blockTag: block,
        })),
      ];
      for (const [i, c] of before.collateral.entries()) {
        const numerator = c.accounted * shares;
        assert.equal(
          preview[i],
          (numerator + (deposit ? before.outstanding - 1n : 0n)) /
            before.outstanding,
        );
      }
      const leg: {
        kind: string;
        approvalHash: string;
        approved: bigint;
        block: number;
        before: {
          walletUsdt: bigint;
          walletShares: bigint;
          outstanding: bigint;
          inventory: bigint;
          routerBalances: bigint[];
          collateral: {
            token: string | Addressable;
            accounted: bigint;
            actual: bigint;
          }[];
        };
        preview: unknown[];
        shares: bigint;
        expectedUsdt: unknown;
        maxUsdt: unknown;
        quoteBudget: unknown;
        minUsdt: unknown;
        deadline: unknown;
        receipt?: string;
        receiptBlock?: number;
        after?: {
          walletUsdt: bigint;
          walletShares: bigint;
          outstanding: bigint;
          inventory: bigint;
          routerBalances: bigint[];
          collateral: {
            token: string | Addressable;
            accounted: bigint;
            actual: bigint;
          }[];
        };
        netUsdt?: bigint;
        usdcSettled?: unknown;
        stableSwapLogIndices?: number[];
        uiStatus?: string;
        displayedBlock?: number;
      } = {
        kind,
        approvalHash: approval.hash,
        approved: allowance,
        block,
        before,
        preview,
        shares,
        expectedUsdt,
        maxUsdt: args.maxUsdt,
        quoteBudget: args.quoteBudget,
        minUsdt: args.minUsdt,
        deadline: args.deadline,
      };
      arrayValue(recordValue(result).legs).push(leg);
      await review.screenshot({ path: path.join(dir, kind + "-review.png") });
      await button("Confirm transaction").click();
      const status = panel.getByText(/Transaction confirmed in block/);
      await expect(status).toBeVisible({ timeout: 60000 });
      assert.equal(signing().length, first + 2);
      const receipt = await record(kind, router.target);
      assert.equal(signing().at(-1)!.calldata, details.data);
      await expect(status).toContainText(receipt.hash);
      const snapshot = tab.locator("[data-live-block]");
      await expect
        .poll(
          async () => Number(await snapshot.getAttribute("data-live-block")),
          { timeout: 60000 },
        )
        .toBeGreaterThanOrEqual(receipt.blockNumber);
      const after = await state(receipt.blockNumber);
      const direction = deposit ? 1n : -1n;
      const netUsdt = direction * (before.walletUsdt - after.walletUsdt);
      assert.equal(netUsdt, expectedUsdt);
      assert(deposit ? netUsdt <= cap : netUsdt >= args.minUsdt);
      assert.equal(
        after.walletShares - before.walletShares,
        direction * shares,
      );
      assert.equal(after.outstanding - before.outstanding, direction * shares);
      assert.equal(after.inventory - before.inventory, -direction * shares);
      assert.deepEqual(after.routerBalances, before.routerBalances);
      assert.equal(
        await input.allowance(account, router.target, {
          blockTag: receipt.blockNumber,
        }),
        0n,
      );
      for (const [i, c] of after.collateral.entries()) {
        assert.equal(
          c.accounted - before.collateral[i].accounted,
          direction * preview[i],
        );
        assert.equal(
          c.actual - before.collateral[i].actual,
          direction * preview[i],
        );
      }

      const fill = eventArgs(
        receipt,
        router,
        deposit ? "DepositedUsdt" : "RedeemedUsdt",
      );
      const vaultFill = eventArgs(
        receipt,
        vault,
        deposit ? "DepositedQuote" : "RedeemedQuote",
      );
      assert.deepEqual([...fill].slice(0, 4), [
        account,
        vault.target,
        shares,
        netUsdt,
      ]);
      assert.deepEqual([...vaultFill], [router.target, shares, fill[4]]);
      assert(fill[4] > 0n && (!deposit || fill[4] <= budget));
      const stableSwaps = receipt.logs.filter(
        (log: { address: string; topics: readonly string[] }) =>
          log.address === getAddress(route.pool) &&
          log.topics[0] ===
            id("Swap(address,address,int256,int256,uint160,uint128,int24)"),
      );
      assert.equal(stableSwaps.length, deposit && fill[4] < budget ? 2 : 1);
      Object.assign(leg, {
        receipt: receipt.hash,
        receiptBlock: receipt.blockNumber,
        after,
        netUsdt,
        usdcSettled: fill[4],
        stableSwapLogIndices: stableSwaps.map((l) => l.index),
        uiStatus: await status.innerText(),
        displayedBlock: Number(await snapshot.getAttribute("data-live-block")),
      });
      await panel.screenshot({ path: path.join(dir, kind + "-confirmed.png") });
      return leg;
    }

    try {
      await tab.route("**/api/assets?**", emptyCatalogPage);
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Open " + symbol, exact: true })
        .first()
        .click();
      const mint = await execute(true);
      const redeem = await execute(false);
      assert.equal(signing().length, 4);
      assert.equal(redeem.after!.walletShares, mint.before.walletShares);
      assert.equal(redeem.after!.inventory, mint.before.inventory);
      assert.equal(redeem.after!.outstanding, mint.before.outstanding);
      const dust = redeem.after!.collateral.map((c, i) => {
        const retained =
          bigintValue(c.accounted) -
          bigintValue(mint.before.collateral[i].accounted);
        assert.equal(
          retained,
          bigintValue(mint.preview[i]) - bigintValue(redeem.preview[i]),
        );
        assert(retained === 0n || retained === 1n);
        return { asset: c.token, retained };
      });
      assert.deepEqual(errors, []);
      const evidenceActual = (result.actual = {
        exactShares: shares,
        spentUsdt: mint.netUsdt,
        receivedUsdt: redeem.netUsdt,
        cap,
        minimum: redeem.minUsdt,
        dust,
        noncreatorSigningRequests: signing().length,
      });
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 5000 })
          .catch(() => "")
      ).slice(-9000);
      result.browserErrors = errors;
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);
