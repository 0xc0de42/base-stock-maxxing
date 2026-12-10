import { addressValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import { Addressable, parseUnits } from "ethers";
import { forkCase } from "./fixture.mts";
import { launchFixture } from "./launch.mts";
import {
  BANKR,
  NOICE,
  inputs,
  prepareAction,
  tokenAt,
  vaultAt,
  weights,
} from "./mixed.mts";
await forkCase(
  "MX4",
  "Create a mixed V3/V4 basket, deposit USDC through its stored routes, then redeem to USDC.",
  "Signed caps, exact share deltas, proportional custody and cleared router/executor allowances reconcile.",
  async (qa) => {
    const args = inputs(qa, "MX4", weights(NOICE, BANKR));
    args.form.seed = "999000000";
    args.form.nav = "0.00000001";
    const { launch, review, creator } = await launchFixture(qa, args);
    const vault = vaultAt(qa, present(launch.createdVault)),
      shares = tokenAt(qa, present(launch.createdToken)),
      cash = tokenAt(qa, qa.manifest.settlementToken);
    const { factory, executor } = qa.manifest.contracts;
    const router = "0x2626664c2603336E57B271c5C0b26F421741e481";
    const trader = (await qa.signer(3)).address;
    assert.notEqual(trader, creator);
    const tokens = [...(await vault.constituents())].map((a) => tokenAt(qa, a));
    const protocols = await Promise.all(
      tokens.map(async (t) =>
        Number((await vault.executionRoute(t.target)).protocol),
      ),
    );
    assert.deepEqual(
      protocols,
      tokens.map((t) => (t.target === NOICE ? 1 : 0)),
    );
    const dust = 1n;
    const donor = cash.connect(await qa.signer(2));
    for (const recipient of [vault.target, executor]) {
      const sent = await (
        await donor.getFunction("transfer")(recipient, dust)
      ).wait();
      assert.equal(sent.status, 1);
      qa.result.transactions.push({
        action: "Pre-existing USDC",
        recipient,
        hash: sent.hash,
        amount: dust,
      });
    }
    const snap = async () => ({
      cash: await cash.balanceOf(trader),
      shares: await shares.balanceOf(trader),
      supply: await vault.outstandingSupply(),
      vaultCash: await cash.balanceOf(vault.target),
      collateral: await Promise.all(
        tokens.map((t) => vault.collateralBalance(t.target)),
      ),
      custody: await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
    });
    async function cleared() {
      for (const t of [cash, ...tokens]) {
        assert.equal(await t.allowance(vault.target, executor), 0n);
        assert.equal(await t.allowance(factory, executor), 0n);
        assert.equal(await t.allowance(executor, router), 0n);
        assert.equal(
          await t.balanceOf(executor),
          t.target === cash.target ? dust : 0n,
        );
      }
    }
    await cleared();
    const quantity = parseUnits("100000", 18),
      maxQuote = parseUnits("10", 6);
    const before = await snap(),
      required = [...(await vault.previewDeposit(quantity))];
    const deposit = await prepareAction(qa, 3, {
      kind: "depositQuote",
      vault: addressValue(vault.target),
      shares: quantity,
      maxQuote,
    });
    const after = await snap(),
      spent = before.cash - after.cash;
    assert(spent > 0n && spent < maxQuote);
    const receipt = await qa.rpc.getTransactionReceipt(deposit.hash);
    const cashTransfers = receipt!.logs
      .filter(
        (l: { address: string | Addressable; topics: readonly string[] }) =>
          l.address === cash.target &&
          l.topics[0] === cash.interface.getEvent("Transfer")!.topicHash,
      )
      .map(
        (l: { topics: ReadonlyArray<string>; data: string }) =>
          cash.interface.parseLog(l)!.args,
      );
    assert.deepEqual(
      cashTransfers
        .filter((t) => t.from === trader && t.to === vault.target)
        .map((t) => t.value),
      [maxQuote],
    );
    assert.deepEqual(
      cashTransfers
        .filter((t) => t.from === vault.target && t.to === trader)
        .map((t) => t.value),
      [maxQuote - spent],
    );
    assert.equal(after.vaultCash, before.vaultCash);
    assert.equal(after.shares - before.shares, quantity);
    assert.equal(after.supply - before.supply, quantity);
    assert.deepEqual(
      after.collateral,
      before.collateral.map((v, i) => v + required[i]),
    );
    assert.deepEqual(after.collateral, after.custody);
    await cleared();
    const returns = [...(await vault.previewRedeem(quantity))];
    const redeem = await prepareAction(qa, 3, {
      kind: "redeemQuote",
      vault: addressValue(vault.target),
      shares: quantity,
      minQuote: 1n,
    });
    const final = await snap();
    assert.equal(final.shares, before.shares);
    assert.equal(final.supply, before.supply);
    assert.equal(final.vaultCash, before.vaultCash);
    assert.deepEqual(
      final.collateral,
      after.collateral.map((v, i) => v - returns[i]),
    );
    assert.deepEqual(final.custody, final.collateral);
    assert(final.cash - after.cash >= 1n);
    await cleared();
    qa.result.lifecycle = {
      launch,
      assets: review.draft.basket.assets,
      protocols,
      quantity,
      required,
      returns,
      before,
      after,
      final,
      spent,
      proceeds: final.cash - after.cash,
      deposit,
      redeem,
    };
  },
);
