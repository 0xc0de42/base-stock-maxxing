import type { Response } from "@playwright/test";
import { present } from "../../../scripts/lib/values.cts";
import { poolPurchase } from "./pool-purchase.mts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  AbiCoder,
  Contract,
  Interface,
  TransactionResponse,
  formatUnits,
  getAddress,
  keccak256,
  parseUnits,
} from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import executorArtifact from "../../../contracts/dist/V4Executor.json" with { type: "json" };
import routerArtifact from "../../../contracts/dist/FusionUsdtRouter.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

const underlying = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);
const tokenAbi = [
  ...erc20,
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function transfer(address,uint256) returns(bool)",
];
const swaps = new Interface([
  "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
]);

await forkCase(
  "I3",
  "Review a USDT redemption, execute a constituent sale from a second wallet, then confirm the original review.",
  "The refreshed simulation rejects the reviewed minimum. The failed attempt makes no wallet submission and changes no wallet, vault or router balances.",
  async (qa) => {
    const { rpc, app, manifest, origin, dir, result } = qa;
    const owner = await qa.signer(2),
      mover = await qa.signer(3);
    if (manifest.venue === "bankr") {
      // Buy enough of the constituent for the mover's later sale to cross
      // the slippage floor on the seeded Bankr curve.
      const fill = await poolPurchase(qa.backend(2), {
        account: getAddress(owner.address),
        token: underlying,
        amountIn: 100_000_000n,
        slippageBps: 100,
      });
      const evidenceFunding = (result.funding = {
        hash: fill.hash,
        block: fill.blockNumber,
        received: fill.received,
      });
    }
    const { launch } = await launchFixture(qa, {
      form: {
        name: "QA Slippage Basket",
        symbol: "QASLIP",
        nav: "0.000000001",
        picks: [{ asset: underlying, weight: "100" }],
      },
      funding: { mode: "inKind" },
    });
    const vault = new Contract(present(launch.createdVault), vaultAbi, app);
    const shares = new Contract(present(launch.createdToken), tokenAbi, app);
    const router = new Contract(
      present(manifest.usdtRouter),
      routerArtifact.abi,
      app,
    );
    const executor = new Contract(
      manifest.contracts.executor,
      executorArtifact.abi,
      mover,
    );
    const asset = new Contract(underlying, tokenAbi, app);
    const quote = new Contract(manifest.settlementToken, tokenAbi, app);
    const usdt = new Contract(await router.USDT(), tokenAbi, app);
    const wallets = {
      wallet: owner.address,
      router: router.target,
      vault: vault.target,
      mover: mover.address,
    };
    const tokens = { shares, constituent: asset, usdc: quote, usdt };
    const quantity = (await shares.balanceOf(owner.address)) / 2n;
    const sale = (await asset.balanceOf(owner.address)) / 2n;
    assert(quantity > 0n && sale > 0n);
    const route = (await vault.route(underlying)).toArray(true).reverse();
    assert.equal(route.length, 1);
    const poolType =
      executor.interface.getFunction("exactInput")!.inputs[0].arrayChildren;
    const poolId = keccak256(
      AbiCoder.defaultAbiCoder().encode([present(poolType)], [route[0]]),
    );
    const poolSlot = keccak256(
      AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [poolId, 6]),
    );
    const manager = getAddress(manifest.native.poolManager);
    const sqrtPrice = async (block: number) =>
      BigInt(await rpc.getStorage(manager, poolSlot, block)) &
      ((1n << 160n) - 1n);
    Object.assign(result, {
      chainId: manifest.chainId,
      accounts: wallets,
      tokens: Object.fromEntries(
        Object.entries(tokens).map(([k, t]) => [k, t.target]),
      ),
      executor: executor.target,
      manager,
      poolId,
      shareAmount: quantity,
    });

    async function record(action: string, tx: TransactionResponse | null) {
      const receipt = await tx!.wait();
      assert.equal(receipt!.status, 1);
      result.transactions.push({
        action,
        hash: receipt!.hash,
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
        from: tx!.from,
        to: tx!.to,
        nonce: tx!.nonce,
        calldata: tx!.data,
        valueWei: tx!.value,
        chainId: tx!.chainId,
        gasFeeWei: receipt!.fee,
        status: receipt!.status,
      });
      return receipt;
    }
    async function balances(block: number) {
      const at = { blockTag: block };
      const entries = await Promise.all(
        Object.entries(wallets).map(async ([key, address]) => {
          const amounts = await Promise.all(
            Object.entries(tokens).map(async ([name, t]) => [
              name,
              await t.balanceOf(address, at),
            ]),
          );
          return [
            key,
            {
              ...Object.fromEntries(amounts),
              nativeWei: await app.getBalance(address, block),
            },
          ];
        }),
      );
      const [outstanding, inventory, backing, allowance, nonce] =
        await Promise.all([
          vault.outstandingSupply(at),
          vault.inventory(at),
          vault.collateralBalance(underlying, at),
          shares.allowance(owner.address, router.target, at),
          app.getTransactionCount(owner.address, block),
        ]);
      return {
        ...Object.fromEntries(entries),
        outstanding,
        inventory,
        backing,
        shareAllowance: allowance,
        walletNonce: nonce,
      };
    }

    await record(
      "Fund the separate trader with the constituent",
      await asset.connect(owner).getFunction("transfer")(mover.address, sale),
    );
    await record(
      "Trader approves the constituent sale",
      await asset.connect(mover).getFunction("approve")(executor.target, sale),
    );
    const tab = await qa.page();
    const { calls } = await installWallet(
      tab,
      qa,
      2,
      [shares.target, router.target],
      { connected: false },
    );
    const panel = tab
      .locator("section")
      .filter({
        has: tab.getByRole("heading", { name: "USDT deposit and withdrawal" }),
      })
      .last();
    const button = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    try {
      await tab.route("**/api/assets?**", emptyCatalogPage);
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .getByRole("button", { name: "Open QASLIP", exact: true })
        .first()
        .click();
      await panel.getByLabel("USDT action").selectOption("withdraw");
      await panel
        .getByLabel(/Shares to redeem/)
        .fill(formatUnits(quantity, 18));
      await panel.getByLabel("Withdrawal slippage (%)").fill("0.10");
      await button("Prepare review").click();
      await button("Approve bounded amounts").click();
      await expect(button("Confirm transaction")).toBeEnabled({
        timeout: 60000,
      });

      const approvalCalls = calls.filter(
        (call) => call.method === "eth_sendTransaction",
      );
      assert.equal(approvalCalls.length, 1);
      const approvalTx = await rpc.getTransaction(
        present(approvalCalls[0].hash),
      );
      assert.equal(approvalTx!.from, owner.address);
      assert.equal(approvalTx!.to, shares.target);
      assert.deepEqual(
        [...shares.interface.decodeFunctionData("approve", approvalTx!.data)],
        [router.target, quantity],
      );
      const approval = await record(
        "Wallet approves the exact reviewed share quantity",
        approvalTx,
      );
      const beforeApproval = await balances(approval!.blockNumber - 1);
      const afterApproval = await balances(approval!.blockNumber);
      assert.equal(beforeApproval.shareAllowance, 0n);
      assert.deepEqual(afterApproval, {
        ...beforeApproval,
        shareAllowance: quantity,
        walletNonce: beforeApproval.walletNonce + 1,
        wallet: {
          ...beforeApproval.wallet,
          nativeWei: beforeApproval.wallet.nativeWei - approval!.fee,
        },
      });
      const evidenceRedemptionApproval = (result.redemptionApproval = {
        before: beforeApproval,
        after: afterApproval,
      });

      const review = panel.locator("section").filter({
        has: tab.getByRole("heading", { name: "Review transaction" }),
      });
      await review.getByText("Contract call details").click();
      const details = JSON.parse(await review.locator("pre").innerText());
      assert.equal(details.chainId, manifest.chainId);
      assert.equal(getAddress(details.to), router.target);
      assert.equal(details.from, owner.address);
      const [target, sharesRaw, floor, deadline] =
        router.interface.decodeFunctionData("redeemUsdt", details.data);
      assert.equal(target, vault.target);
      assert.equal(sharesRaw, quantity);
      const reviewBlock = Number(
        (await review.innerText())
          .match(/Block ([\d,]+) ·/)![1]
          .replaceAll(",", ""),
      );
      const showRaw = async (label: RegExp) =>
        parseUnits(
          (await review.getByText(label).innerText())
            .match(/· ([\d.,]+) USDT/)![1]
            .replaceAll(",", ""),
          6,
        );
      const expected = await showRaw(/^Simulated proceeds ·/);
      assert.equal(await showRaw(/^Minimum received ·/), floor);
      assert.equal(floor, (expected * 9990n) / 10000n);
      const redemption = router.connect(owner).getFunction("redeemUsdt");
      assert.equal(
        await redemption.staticCall(target, sharesRaw, floor, deadline, {
          blockTag: reviewBlock,
        }),
        expected,
      );
      const evidenceReview = (result.review = {
        reviewBlock,
        account: details.from,
        target: details.to,
        calldata: details.data,
        simulatedUsdtRaw: expected,
        minUsdtRaw: floor,
        slippageBps: 10,
        deadline,
      });
      await review.screenshot({ path: path.join(dir, "review.png") });

      const saleArgs = [
        route,
        underlying,
        quote.target,
        sale,
        1n,
        mover.address,
        deadline,
      ];
      const proceeds = await executor.exactInput.staticCall(...saleArgs);
      saleArgs[4] = proceeds;
      const moved = await record(
        "Separate wallet sells the basket constituent",
        await executor.exactInput(...saleArgs),
      );
      const block = moved!.blockNumber;
      assert(block > reviewBlock);
      const events = moved!.logs.filter(
        (l: { address: string; topics: readonly string[] }) =>
          l.address === manager &&
          l.topics[0] === swaps.getEvent("Swap")!.topicHash &&
          l.topics[1] === poolId,
      );
      assert.equal(events.length, 1);
      const event = swaps.parseLog(events[0])!.args;
      const priceBefore = await sqrtPrice(block - 1),
        priceAfter = await sqrtPrice(block);
      assert.equal(priceAfter, event.sqrtPriceX96);
      assert.notEqual(priceAfter, priceBefore);
      const afterSale = await balances(block);
      assert.deepEqual(afterSale, {
        ...afterApproval,
        mover: {
          ...afterApproval.mover,
          nativeWei: afterApproval.mover.nativeWei - moved!.fee,
          constituent: afterApproval.mover.constituent - sale,
          usdc: afterApproval.mover.usdc + proceeds,
        },
      });
      const refreshed = await redemption.staticCall(
        target,
        sharesRaw,
        1n,
        deadline,
        { blockTag: block },
      );
      assert(
        refreshed < floor,
        "The price-moving swap must cross the original minimum",
      );
      const evidencePriceMove = (result.priceMove = {
        block,
        hash: moved!.hash,
        eventIndex: events[0].index,
        sold: sale,
        proceedsUsdcRaw: proceeds,
        amount0: event.amount0,
        amount1: event.amount1,
        sqrtPriceX96Before: priceBefore,
        sqrtPriceX96After: priceAfter,
        obtainableUsdtRaw: refreshed,
        belowReviewedMinimumBy: floor - refreshed,
      });

      const executionCalls: {
        call: { id: number; params: [unknown, string] };
        response: Response;
      }[] = [];
      const capture = (response: Response) => {
        if (
          new URL(response.url()).pathname !== "/api/rpc" ||
          response.request().method() !== "POST"
        )
          return;
        const payload = response.request().postDataJSON();
        for (const call of [payload].flat()) {
          if (
            call.method === "eth_call" &&
            call.params[0].data === details.data
          )
            executionCalls.push({ call, response });
        }
      };
      tab.on("response", capture);
      const start = calls.length;
      const evidenceBeforeAttempt = (result.beforeAttempt = {
        block,
        hash: moved!.blockHash,
        balances: afterSale,
      });
      await button("Confirm transaction").click();
      const error = panel.getByRole("alert");
      await expect(error).toContainText(/Too little received/i, {
        timeout: 60000,
      });
      const failed = executionCalls.find(
        ({ call }) => Number(BigInt(call.params[1])) === block,
      );
      assert(
        failed,
        "Browser must simulate the exact reviewed calldata at the price-moving block",
      );
      const reply = [await failed.response.json()]
        .flat()
        .find((entry) => entry.id === failed.call.id);
      assert.match(JSON.stringify(reply.error), /Too little received/i);
      const attemptedWrites = calls
        .slice(start)
        .filter((call) => call.method === "eth_sendTransaction");
      assert.deepEqual(attemptedWrites, []);
      const last = await rpc.getBlock("latest");
      const evidenceAfterAttempt = (result.afterAttempt = {
        block: last!.number,
        hash: last!.hash,
        balances: await balances(last!.number),
      });
      assert.deepEqual(evidenceAfterAttempt, evidenceBeforeAttempt);
      const evidenceRejection = (result.rejection = {
        text: await error.innerText(),
        walletSubmissions: attemptedWrites,
        gasFeeWei: 0n,
        simulation: { call: failed.call, error: reply.error },
      });
      await panel.screenshot({ path: path.join(dir, "blocked.png") });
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
