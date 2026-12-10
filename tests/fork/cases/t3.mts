import { transactionEnvelope } from "../../helpers/wallet-request.cts";
import { transferArgs, swapArgs } from "../../helpers/event-args.cts";
import type { PoolKey } from "../../../frontend/src/fusion/live/types.ts";
import {
  recordValue,
  arrayValue,
  addressValue,
} from "../../helpers/assert-values.cts";
import type { WalletRequest } from "../../helpers/browser-globals.js";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  AbiCoder,
  Addressable,
  BlockTag,
  Contract,
  Interface,
  formatUnits,
  getAddress,
  keccak256,
  parseUnits,
} from "ethers";
import executorArtifact from "../../../contracts/dist/V4Executor.json" with { type: "json" };
import vaultArtifact from "../../../contracts/dist/FusionVault.json" with { type: "json" };
import { tradingTerms } from "./native-reads.mts";
import { forkCase } from "./fixture.mts";

const erc = new Interface([
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function decimals() view returns(uint8)",
  "function symbol() view returns(string)",
  "function approve(address,uint256)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const manager = new Interface([
  "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
]);
const executor = new Interface(executorArtifact.abi);
const poolType = executor.getFunction("exactInput")!.inputs[0].arrayChildren;
const poolIdOf = (key: PoolKey) =>
  keccak256(AbiCoder.defaultAbiCoder().encode([poolType!], [key]));
const token = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);

await forkCase(
  "T3",
  "Buy shares on market detail, then sell one third of the acquired shares rounded down to one share base unit.",
  "Each trade matches its reviewed input, minimum, net transfers and fees. Vault outstanding shares, inventory and collateral stay constant.",
  async ({ origin, dir, manifest, rpc, app, signer, page, result }) => {
    const account = (await signer(2)).address;
    const spender = getAddress(manifest.contracts.executor);
    const poolManager = getAddress(manifest.native.poolManager);
    const factory = new Contract(
      manifest.contracts.factory,
      ["function vaultOf(address) view returns(address)"],
      app,
    );
    const vault = new Contract(
      await factory.vaultOf(token),
      vaultArtifact.abi,
      app,
    );
    const inventory = new Contract(
      manifest.contracts.inventory,
      ["function balanceOf(address,address) view returns(uint256)"],
      app,
    );
    const [key, constituents] = await Promise.all([
      vault.pool(),
      vault.constituents(),
    ]);
    const poolId = poolIdOf(key);
    const terms = await tradingTerms({ manifest, app, rpc }, token, poolId);
    const { buyTaxRate, sellTaxRate, taxScale } = terms;
    async function asset(address: string | Addressable) {
      const contract = new Contract(address, erc, app);
      const [symbol, decimals] = await Promise.all([
        contract.symbol(),
        contract.decimals(),
      ]);
      return {
        address: getAddress(
          typeof address === "string" ? address : await address.getAddress(),
        ),
        symbol,
        decimals: Number(decimals),
        contract,
      };
    }
    const [shares, cash, ...assets] = await Promise.all(
      [token, manifest.settlementToken, ...constituents].map(asset),
    );
    const meta = ({
      address,
      symbol,
      decimals,
    }: Awaited<ReturnType<typeof asset>>) => ({ address, symbol, decimals });
    Object.assign(result, {
      account,
      chainId: manifest.chainId,
      shares: meta(shares),
      settlement: meta(cash),
      vault: vault.target,
      executor: spender,
      poolId,
      poolManager,
      assets: assets.map(meta),
      hook: terms,
      legs: [],
    });
    async function readState(block: BlockTag | undefined) {
      const at = { blockTag: block };
      const [
        cashRaw,
        sharesRaw,
        gasWei,
        outstanding,
        reserve,
        custody,
        collateral,
      ] = await Promise.all([
        cash.contract.balanceOf(account, at),
        shares.contract.balanceOf(account, at),
        app.getBalance(account, block),
        vault.outstandingSupply(at),
        vault.inventory(at),
        inventory.balanceOf(token, vault.target, at),
        Promise.all(
          assets.map(async (a) => ({
            asset: a.address,
            accounted: await vault.collateralBalance(a.address, at),
            actual: await a.contract.balanceOf(vault.target, at),
          })),
        ),
      ]);
      return {
        block,
        cashRaw,
        sharesRaw,
        gasWei,
        vault: { outstanding, inventory: reserve, custody, collateral },
      };
    }
    const tab = await page();
    const panel = tab
      .locator("section")
      .filter({
        has: tab.getByRole("heading", { name: "Basket and pool", exact: true }),
      })
      .last();
    const reviewPanel = panel.locator("section").filter({
      has: tab.getByRole("heading", { name: "Review transaction" }),
    });
    const button = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    type State = Awaited<ReturnType<typeof readState>>;
    type Asset = Awaited<ReturnType<typeof asset>>;
    type Leg = {
      side: "buy" | "sell";
      input: ReturnType<typeof meta>;
      output: ReturnType<typeof meta>;
      inputRaw: bigint;
      before: State;
      after?: State;
      allowanceBeforeRaw?: bigint;
      review?: {
        block: number;
        data: string;
        text: string;
        visibleRaw: bigint;
        expectedRaw: bigint;
        minimumRaw: bigint;
        displayUnit: bigint;
        slippageBps: number;
      };
      ui?: { receipt: string; snapshotBlock: number };
      transfers?: Array<
        ReturnType<typeof transferArgs> & { index: number; token: string }
      >;
      actual?: {
        paidRaw: bigint;
        receivedRaw: bigint;
        poolInputRaw: bigint;
        poolOutputRaw: bigint;
        inputHookFeeRaw: bigint;
        outputHookFeeRaw: bigint;
        expectedTaxRaw: bigint;
        lpFeePips: bigint;
        totalGasWei: bigint;
      };
    };
    const legs: Leg[] = [];
    result.legs = legs;
    const transactions: {
      action: string;
      method: string;
      from: string;
      to: string;
      hash: string;
      data: string;
    }[] = [];
    result.transactions = transactions;
    let connected = false,
      leg: Leg;
    const pageErrors: unknown = [];
    tab.on("pageerror", (error) => arrayValue(pageErrors).push(error.message));
    await tab.exposeFunction(
      "t3Wallet",
      async ({ method, params = [] }: WalletRequest) => {
        if (method === "eth_accounts") return connected ? [account] : [];
        if (method === "eth_requestAccounts") {
          connected = true;
          return [account];
        }
        if (method === "eth_sendTransaction") {
          const tx = transactionEnvelope(params[0]);
          assert(connected && leg);
          assert.equal(getAddress(tx.from), account);
          assert.equal(BigInt(tx.value ?? 0), 0n);
          const to = getAddress(tx.to);
          const swap = to === spender;
          if (swap) {
            assert(
              leg.review,
              "The browser must display the final review before signing.",
            );
            assert.equal(tx.data, leg.review.data);
          } else {
            assert.equal(to, leg.input.address);
            const [approvedSpender, amount] = erc.decodeFunctionData(
              "approve",
              tx.data,
            );
            assert.equal(approvedSpender, spender);
            assert.equal(amount, leg.inputRaw);
          }
          const hash = await rpc.send(method, params);
          transactions.push({
            action: leg.side + (swap ? " swap" : " approval"),
            method,
            from: account,
            to,
            hash,
            data: tx.data,
          });
          return hash;
        }
        assert(
          /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
            method,
          ),
          method,
        );
        return rpc.send(method, params);
      },
    );
    await tab.addInitScript(() => {
      window.ethereum = { request: (args) => window.t3Wallet(args) };
    });

    async function trade(
      side: "buy" | "sell",
      input: Asset,
      output: Asset,
      inputRaw: bigint,
    ) {
      leg = {
        side,
        input: meta(input),
        output: meta(output),
        inputRaw,
        before: await readState(await rpc.getBlockNumber()),
      };
      legs.push(leg);
      const start = transactions.length;
      const buy = side === "buy";
      await panel
        .getByLabel("Basket or pool action")
        .selectOption(buy ? "poolBuy" : "poolSell");
      await panel
        .getByLabel(buy ? /Amount to spend/ : /Shares to sell/)
        .fill(formatUnits(inputRaw, input.decimals));
      await panel.getByLabel("Pool slippage limit (%)").fill("1");
      const allowance = await input.contract.allowance(account, spender, {
        blockTag: leg.before.block,
      });
      leg.allowanceBeforeRaw = allowance;
      await button("Prepare review").click();
      if (allowance < inputRaw) await button("Approve bounded amounts").click();
      await expect(button("Confirm transaction")).toBeEnabled({
        timeout: 60000,
      });
      await reviewPanel
        .getByText("Contract call details", { exact: true })
        .click();
      const details = JSON.parse(await reviewPanel.locator("pre").innerText());
      const reviewText = await reviewPanel.innerText();
      const block = Number(
        reviewText.match(/Block ([\d,]+) ·/)![1].replaceAll(",", ""),
      );
      assert.equal(details.from, account);
      assert.equal(details.chainId, manifest.chainId);
      assert.equal(getAddress(details.to), spender);
      const args = executor.decodeFunctionData("exactInput", details.data);
      assert.equal(args.route.length, 1);
      assert.equal(poolIdOf(args.route[0]), poolId);
      assert.equal(args.recipient, account);
      assert.equal(args.input, input.address);
      assert.equal(args.output, output.address);
      assert.equal(args.amountIn, inputRaw);
      const simulated = await app.call({
        to: spender,
        from: account,
        data: details.data,
        blockTag: block,
      });
      const [expectedRaw] = executor.decodeFunctionResult(
        "exactInput",
        simulated,
      );
      assert.equal(args.minOut, (expectedRaw * 99n) / 100n);
      const visible = await reviewPanel
        .getByText(/^Minimum received:/)
        .innerText();
      assert(visible.endsWith(" " + output.symbol), visible);
      const visibleRaw = parseUnits(
        visible.match(/Minimum received: ([\d,.]+)/)![1].replaceAll(",", ""),
        output.decimals,
      );
      const displayUnit = 10n ** BigInt(Math.max(0, output.decimals - 6));
      assert.equal(
        visibleRaw,
        (args.minOut / displayUnit) * displayUnit,
        visible,
      );
      leg.review = {
        block,
        data: details.data,
        text: visible,
        visibleRaw,
        expectedRaw,
        minimumRaw: args.minOut,
        displayUnit,
        slippageBps: 100,
      };
      await reviewPanel.screenshot({
        path: path.join(dir, side + "-review.png"),
      });
      await button("Confirm transaction").click();
      const status = panel.getByText(/Transaction confirmed in block/);
      await status.waitFor({ timeout: 90000 });
      const requests = transactions.slice(start);
      assert.deepEqual(
        requests.map((r) => r.action),
        allowance < inputRaw
          ? [side + " approval", side + " swap"]
          : [side + " swap"],
      );
      let totalGasWei = 0n,
        receipt;
      for (const req of requests) {
        const [mined, tx] = await Promise.all([
          app.getTransactionReceipt(req.hash),
          app.getTransaction(req.hash),
        ]);
        assert.equal(mined?.status, 1);
        assert.equal(tx!.from, account);
        assert.equal(tx!.to, req.to);
        assert.equal(tx!.data, req.data);
        assert.equal(tx!.chainId, BigInt(manifest.chainId));
        totalGasWei += mined.fee;
        Object.assign(req, {
          nonce: tx!.nonce,
          chainId: Number(tx!.chainId),
          block: mined.blockNumber,
          blockHash: mined.blockHash,
          status: mined.status,
          gasUsed: mined.gasUsed,
          gasPrice: mined.gasPrice,
          gasFeeWei: mined.fee,
        });
        receipt = mined;
      }
      await expect(status).toContainText(receipt!.hash);
      const liveBlock = tab.locator("[data-live-block]");
      await expect
        .poll(
          async () => Number(await liveBlock.getAttribute("data-live-block")),
          { timeout: 60000 },
        )
        .toBeGreaterThanOrEqual(receipt!.blockNumber);
      leg.ui = {
        receipt: await status.innerText(),
        snapshotBlock: Number(await liveBlock.getAttribute("data-live-block")),
      };
      leg.after = await readState(receipt!.blockNumber);
      leg.transfers = receipt!.logs
        .filter(
          (l) =>
            [input.address, output.address].includes(addressValue(l.address)) &&
            l.topics[0] === erc.getEvent("Transfer")!.topicHash,
        )
        .map((l) => {
          const { from, to, value } = transferArgs(erc, l);
          return { index: l.index, token: l.address, from, to, value };
        });
      const poolEvents = receipt!.logs.filter(
        (l) =>
          l.address === poolManager &&
          l.topics[0] === manager.getEvent("Swap")!.topicHash &&
          l.topics[1] === poolId,
      );
      assert.equal(poolEvents.length, 1);
      const swap = swapArgs(manager, poolEvents[0]);
      assert.equal(swap.sender, spender);
      const zeroForOne = key.currency0 === input.address;
      const poolInputRaw = -(zeroForOne ? swap.amount0 : swap.amount1);
      const poolOutputRaw = zeroForOne ? swap.amount1 : swap.amount0;
      const walletDelta = (asset: Asset) =>
        leg
          .transfers!.filter((t) => t.token === asset.address)
          .reduce(
            (sum, t) =>
              sum +
              (t.to === account ? t.value : 0n) -
              (t.from === account ? t.value : 0n),
            0n,
          );
      const paidRaw = buy
        ? leg.before.cashRaw - leg.after.cashRaw
        : leg.before.sharesRaw - leg.after.sharesRaw;
      const receivedRaw = buy
        ? leg.after.sharesRaw - leg.before.sharesRaw
        : leg.after.cashRaw - leg.before.cashRaw;
      const minedBlock = await app.getBlock(receipt!.blockNumber);
      assert(
        BigInt(minedBlock!.timestamp) >= terms.ordinaryAfter,
        "The fixture must have exited its launch tax window to test ordinary buy and sell fees.",
      );
      const taxNumerator = buy
        ? paidRaw * buyTaxRate
        : poolOutputRaw * sellTaxRate;
      // Bankr FeeMath charges exact-input swaps on the gross quote leg, rounded up.
      const expectedTaxRaw =
        manifest.venue === "bankr"
          ? (taxNumerator + taxScale - 1n) / taxScale
          : taxNumerator / taxScale;
      leg.actual = {
        paidRaw,
        receivedRaw,
        poolInputRaw,
        poolOutputRaw,
        inputHookFeeRaw: paidRaw - poolInputRaw,
        outputHookFeeRaw: poolOutputRaw - receivedRaw,
        expectedTaxRaw,
        lpFeePips: swap.fee,
        totalGasWei,
      };
      assert.equal(walletDelta(input), -paidRaw);
      assert.equal(walletDelta(output), receivedRaw);
      assert.equal(paidRaw, inputRaw);
      assert.equal(receivedRaw, expectedRaw);
      assert(receivedRaw >= args.minOut);
      assert.equal(leg.before.gasWei - leg.after.gasWei, totalGasWei);
      assert.deepEqual(leg.after.vault, leg.before.vault);
      assert.equal(leg.actual.inputHookFeeRaw, buy ? expectedTaxRaw : 0n);
      assert.equal(leg.actual.outputHookFeeRaw, buy ? 0n : expectedTaxRaw);
      await panel.screenshot({ path: path.join(dir, side + "-confirmed.png") });
      return receivedRaw;
    }

    try {
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .getByRole("button", { name: "Open " + shares.symbol, exact: true })
        .first()
        .click();
      await tab
        .getByText("Basket, pool and revenue actions", { exact: true })
        .click();
      const acquired = await trade(
        "buy",
        cash,
        shares,
        parseUnits("10.000001", cash.decimals),
      );
      await trade("sell", shares, cash, acquired / 3n);
      assert.deepEqual(legs[1].after!.vault, legs[0].before.vault);
      assert.deepEqual(pageErrors, []);
      const evidenceActual = (result.actual = {
        acquiredRaw: acquired,
        soldRaw: acquired / 3n,
        retainedFromPurchaseRaw: acquired - acquired / 3n,
      });
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 5000 })
          .catch(() => "")
      ).slice(-9000);
      result.browserErrors = pageErrors;
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);
