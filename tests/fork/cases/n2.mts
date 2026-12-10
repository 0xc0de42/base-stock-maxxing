import type { JsonRpcProvider } from "ethers";
import { stringValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  AbiCoder,
  Addressable,
  Contract,
  keccak256,
  Numeric,
  parseUnits,
} from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchNestedFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

const coder = AbiCoder.defaultAbiCoder();
const q192 = 1n << 192n;
const quoteAbi = [
  ...erc20,
  "function transfer(address,uint256) returns(bool)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
];

// Read V4 storage independently of the client's extsload and valuation code.
// The fixture gives each child constituent a direct USDC route.
async function poolMark(
  app: JsonRpcProvider,
  manager: string,
  pool: readonly unknown[],
  token: string,
  settlement: string,
  block: number,
  amount: bigint,
) {
  const [token0, token1] = pool;
  assert.deepEqual([token0, token1].sort(), [token, settlement].sort());
  const id = keccak256(
    coder.encode(["address", "address", "uint24", "int24", "address"], pool),
  );
  const slot = keccak256(coder.encode(["bytes32", "uint256"], [id, 6]));
  const [price, liquidity] = await Promise.all([
    app.getStorage(manager, slot, block),
    app.getStorage(manager, BigInt(slot) + 3n, block),
  ]);
  const sqrtPriceX96 = BigInt(price) & ((1n << 160n) - 1n);
  assert(sqrtPriceX96 > 0n && (BigInt(liquidity) & ((1n << 128n) - 1n)) > 0n);
  const square = sqrtPriceX96 ** 2n;
  const quoteRaw =
    token0 === token ? (amount * square) / q192 : (amount * q192) / square;
  return { id, sqrtPriceX96, quoteRaw };
}

function displayedAmount(
  text: string,
  symbol: string,
  decimals: string | Numeric | undefined,
) {
  const [value, unit] = text.split(" ");
  assert.equal(unit, symbol);
  return parseUnits(value, decimals);
}

await forkCase(
  "N2",
  "Read the nested parent’s detail, deliver USDC revenue to its child, sync it and read the refreshed parent detail.",
  "With the child pool price, outstanding supply and parent position fixed, the displayed parent vault value changes by its integer-rounded claim on booked child backing.",
  async (qa) => {
    const { app, manifest, result, dir } = qa;
    const { child, parent } = await launchNestedFixture(qa);
    const a = new Contract(present(child.launch.createdVault), vaultAbi, app);
    const b = new Contract(present(parent.launch.createdVault), vaultAbi, app);
    const shares = new Contract(present(child.launch.createdToken), erc20, app);
    const quote = new Contract(manifest.settlementToken, quoteAbi, app);
    const manager = manifest.native.poolManager;
    const [assets, decimals, symbol, quoteDecimals, quoteSymbol, parentAssets] =
      await Promise.all([
        a.constituents(),
        shares.decimals(),
        shares.symbol(),
        quote.decimals(),
        quote.symbol(),
        b.constituents(),
      ]);
    assert.deepEqual([...parentAssets], [shares.target]);
    assert.equal(quoteSymbol, "USDC");
    assert.equal(quoteDecimals, 6n);
    const tab = await qa.page();
    const wallet = await installWallet(tab, qa, 3, [a.target, quote.target]);
    Object.assign(result, {
      child: child.launch,
      parent: parent.launch,
      account: wallet.account,
      childDecimals: Number(decimals),
      quoteToken: quote.target,
      quoteDecimals: Number(quoteDecimals),
      manager,
    });
    const vaultPanel = tab.locator("section").filter({
      has: tab.getByRole("heading", { name: "The vault", exact: true }),
    });
    const row = vaultPanel.getByRole("listitem");
    const basis = vaultPanel.getByText(
      "Each child share is valued at its proportional claim on the child vault’s backing.",
      { exact: true },
    );

    async function snapshot(block: number, label: string) {
      const at = { blockTag: block };
      const [
        header,
        outstandingRaw,
        positionRaw,
        actualPositionRaw,
        pool,
        accumulationRaw,
        retirementRaw,
        pending,
        parentAccumulation,
        parentRetirement,
        parentPending,
        vaultQuoteRaw,
        constituents,
      ] = await Promise.all([
        app.getBlock(block),
        a.outstandingSupply(at),
        b.collateralBalance(shares.target, at),
        shares.balanceOf(b.target, at),
        a.pool(at),
        a.accumulationCash(at),
        a.retirementCash(at),
        a.pendingRevenue(at),
        b.accumulationCash(at),
        b.retirementCash(at),
        b.pendingRevenue(at),
        quote.balanceOf(a.target, at),
        Promise.all(
          assets.map(async (asset) => {
            const [recordedRaw, route] = await Promise.all([
              a.collateralBalance(asset, at),
              a.route(asset, at),
            ]);
            assert.equal(route.length, 1);
            const mark = await poolMark(
              app,
              manager,
              route[0],
              asset,
              stringValue(quote.target),
              block,
              recordedRaw,
            );
            return { asset, recordedRaw, ...mark };
          }),
        ),
      ]);
      assert(positionRaw > 0n && positionRaw < outstandingRaw);
      assert.equal(positionRaw, actualPositionRaw);
      assert.deepEqual([...pending], [0n, 0n, 0n]);
      assert.equal(
        parentAccumulation +
          parentRetirement +
          parentPending[1] +
          parentPending[2],
        0n,
      );
      const childPool = await poolMark(
        app,
        manager,
        pool,
        stringValue(shares.target),
        stringValue(quote.target),
        block,
        positionRaw,
      );
      const backingRaw = constituents.reduce(
        (total, item) => total + item.quoteRaw,
        accumulationRaw + retirementRaw,
      );
      const claimRaw = (positionRaw * backingRaw) / outstandingRaw;
      const remainder = (positionRaw * backingRaw) % outstandingRaw;
      await expect(tab.locator("[data-live-block]")).toHaveAttribute(
        "data-live-block",
        String(block),
        { timeout: 60000 },
      );
      await expect(
        vaultPanel.getByText("Snapshot block " + block, { exact: true }),
      ).toBeVisible();
      await expect(
        vaultPanel.getByText(stringValue(b.target), { exact: true }),
      ).toBeVisible();
      await expect(basis).toBeVisible();
      await expect(row).toHaveCount(1);
      await expect(
        tab.getByText(present(parent.launch.createdToken), { exact: true }),
      ).toBeVisible();
      const quantity = await row.locator("p").innerText();
      const positionValue = await row.locator("span").innerText();
      const vaultValue = await tab
        .locator("dt")
        .filter({ hasText: /^Vault value$/ })
        .locator("../dd")
        .innerText();
      const displayedPositionRaw = displayedAmount(quantity, symbol, decimals);
      const displayedParentRaw = displayedAmount(
        vaultValue,
        quoteSymbol,
        quoteDecimals,
      );
      assert.equal(displayedPositionRaw, positionRaw);
      assert.equal(
        displayedAmount(positionValue, quoteSymbol, quoteDecimals),
        claimRaw,
      );
      assert.equal(displayedParentRaw, claimRaw);
      await vaultPanel.screenshot({
        path: path.join(dir, label + "-position.png"),
      });
      return {
        block,
        hash: header!.hash,
        timestamp: header!.timestamp,
        dateUtc: new Date(header!.timestamp * 1000).toISOString(),
        outstandingRaw,
        positionRaw,
        actualPositionRaw,
        constituents,
        accumulationRaw,
        retirementRaw,
        vaultQuoteRaw,
        backingRaw,
        backingPerWholeChildShare: {
          numerator: backingRaw * 10n ** decimals,
          denominator: outstandingRaw,
        },
        claimRaw,
        remainder,
        childPool,
        displayedParentRaw,
        ui: {
          basis: await basis.innerText(),
          quantity,
          positionValue,
          vaultValue,
          snapshot: "Snapshot block " + block,
        },
      };
    }

    async function send(
      contract: Contract,
      method: string,
      args: (string | bigint | Addressable)[],
    ) {
      const tx = {
        from: wallet.account,
        to: stringValue(contract.target),
        data: contract.interface.encodeFunctionData(method, args),
      };
      const hash = await tab.evaluate(
        (tx) =>
          window.ethereum.request({
            method: "eth_sendTransaction",
            params: [tx],
          }),
        tx,
      );
      // The fork can sit idle after this one transaction. Poll the receipt
      // directly so confirmation does not depend on a subsequent block event.
      await expect
        .poll(
          async () =>
            (await app.getTransactionReceipt(stringValue(hash)))?.status,
          { timeout: 60000 },
        )
        .toBeDefined();
      const [mined, receipt] = await Promise.all([
        app.getTransaction(stringValue(hash)),
        app.getTransactionReceipt(stringValue(hash)),
      ]);
      const request = wallet.calls.find((call) => call.hash === hash);
      assert.equal(request!.method, "eth_sendTransaction");
      assert.equal(request!.account, mined!.from);
      assert.equal(request!.destination, mined!.to);
      assert.equal(request!.nonce, mined!.nonce);
      assert.equal(BigInt(request!.chainId), mined!.chainId);
      assert.equal(request!.calldata, mined!.data);
      assert.equal(receipt!.status, 1);
      result.transactions.push({
        ...request,
        action: method,
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
        status: receipt!.status,
      });
      return receipt;
    }

    try {
      await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .locator("#markets")
        .getByRole("button", {
          name: "Open " + parent.review.draft.symbol,
          exact: true,
        })
        .click();
      const before = (result.before = await snapshot(
        parent.launch.blockNumber,
        "before",
      ));
      const amount = parseUnits("3.456789", quoteDecimals);
      const transfer = await send(quote, "transfer", [a.target, amount]);
      const transfers = transfer!.logs.filter(
        (log: { address: string | Addressable; topics: readonly string[] }) =>
          log.address === quote.target &&
          log.topics[0] === quote.interface.getEvent("Transfer")!.topicHash,
      );
      assert.equal(transfers.length, 1);
      assert.deepEqual(
        [...quote.interface.parseLog(transfers[0])!.args],
        [wallet.account, a.target, amount],
      );
      const sync = await send(a, "syncRevenue", []);
      const events = sync!.logs.filter(
        (log: { address: string | Addressable; topics: readonly string[] }) =>
          log.address === a.target &&
          log.topics[0] === a.interface.getEvent("RevenueSynced")!.topicHash,
      );
      assert.equal(events.length, 1);
      const [creator, accumulation, retirement] = a.interface.parseLog(
        events[0],
      )!.args;
      assert.equal(creator + accumulation + retirement, amount);
      assert(accumulation > 0n);
      assert.equal(retirement, 0n);
      const evidenceRevenueSynced = (result.revenueSynced = {
        hash: sync!.hash,
        logIndex: events[0].index,
        deliveredRaw: amount,
        creator,
        accumulation,
        retirement,
      });
      const after = (result.after = await snapshot(sync!.blockNumber, "after"));
      assert.equal(after.hash, sync!.blockHash);
      assert(after.timestamp > before.timestamp);
      assert.equal(after.vaultQuoteRaw - before.vaultQuoteRaw, amount);
      assert.equal(
        after.accumulationRaw - before.accumulationRaw,
        accumulation,
      );
      assert.equal(after.retirementRaw - before.retirementRaw, retirement);
      assert.equal(
        after.backingRaw - before.backingRaw,
        accumulation + retirement,
      );
      assert.deepEqual(after.constituents, before.constituents);
      assert.deepEqual(after.childPool, before.childPool);
      assert.equal(after.outstandingRaw, before.outstandingRaw);
      assert.equal(after.positionRaw, before.positionRaw);
      assert(
        after.backingPerWholeChildShare.numerator >
          before.backingPerWholeChildShare.numerator,
      );
      const expectedDelta = after.claimRaw - before.claimRaw;
      assert(expectedDelta > 0n);
      assert.equal(
        after.displayedParentRaw - before.displayedParentRaw,
        expectedDelta,
      );
      result.parentValueChangeRaw = expectedDelta;
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 4000 })
          .catch(() => "")
      ).slice(-6000);
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);
