import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { parseUnits, ZeroAddress } from "ethers";
import { forkCase } from "./fixture.mjs";
import { launchFixture } from "./launch.mjs";
import {
  BANKR,
  TEST,
  factoryAt,
  inputs,
  opposite,
  prepareAction,
  registeredMarket,
  tokenAt,
  vaultAt,
  weights,
} from "./mixed.mjs";

await forkCase(
  "MX3",
  "Create a parent with opposite-venue child shares and an ordinary token, then redeem in kind.",
  "The aggregate detail values the child position from its own backing. Redemption transfers child shares without changing the child vault.",
  async (qa) => {
    const issuer = opposite(qa),
      child = await registeredMarket(qa, issuer);
    assert.equal(await factoryAt(qa, qa.manifest).vaultOf(child.token), ZeroAddress);
    const args = inputs(qa, "MX3", weights(child.token, qa.manifest.venue === "bankr" ? BANKR : TEST));
    const { launch, review, creator } = await launchFixture(qa, args);
    const parent = vaultAt(qa, launch.createdVault),
      underlying = vaultAt(qa, child.vault);
    const backed = tokenAt(qa, child.token),
      shares = tokenAt(qa, launch.createdToken);
    const parentAssets = Array.from(await parent.constituents()),
      childAssets = Array.from(await underlying.constituents());
    const i = parentAssets.indexOf(child.token);
    assert(i >= 0);
    const position = await backed.balanceOf(parent.target);
    assert.equal(position, await parent.collateralBalance(child.token));
    const childBackend = qa.backend(2, issuer.venue);
    const block = await childBackend.block();
    const snapshot = await childBackend.load(creator, undefined, block);
    const mark = snapshot.markets.find((m) => m.vault === child.vault);
    assert(mark.valuation.backingQuote > 0n);
    const childSupply = await underlying.outstandingSupply();
    const expectedQuote = (position * mark.valuation.backingQuote) / childSupply;
    const tab = await qa.page();
    await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
    await tab
      .locator("#markets")
      .getByRole("button", { name: "Open " + review.draft.symbol, exact: true })
      .click();
    const vaultPanel = tab
      .locator("section")
      .filter({ has: tab.getByRole("heading", { name: "The vault", exact: true }) });
    await expect(vaultPanel.getByText(/Each child share is valued at its proportional claim/)).toBeVisible();
    const childRow = vaultPanel.getByRole("listitem").filter({ hasText: await backed.symbol() });
    const displayed = (await childRow.locator("span").innerText()).replaceAll(",", "").split(" ");
    assert.equal(parseUnits(displayed[0], 6), expectedQuote);
    await vaultPanel.screenshot({ path: path.join(qa.dir, "recursive-backing.png") });
    const quantity = await shares.balanceOf(creator);
    const preview = [...(await parent.previewRedeem(quantity))];
    assert(preview[i] > 0n);
    const before = await backed.balanceOf(creator);
    const custody = () => Promise.all(childAssets.map((a) => tokenAt(qa, a).balanceOf(child.vault)));
    const oldCustody = await custody();
    const redeemed = await prepareAction(qa, 2, {
      kind: "redeemInKind",
      vault: parent.target,
      shares: quantity,
      minima: preview,
      minQuote: 0n,
    });
    assert.equal((await backed.balanceOf(creator)) - before, preview[i]);
    assert.equal(await parent.collateralBalance(child.token), position - preview[i]);
    assert.deepEqual(await custody(), oldCustody);
    assert.equal(await underlying.outstandingSupply(), childSupply);
    qa.result.nesting = {
      parent: launch,
      child,
      childFactory: issuer.contracts.factory,
      parentAssets,
      position,
      childBacking: mark.valuation.backingQuote,
      childSupply,
      expectedQuote,
      sharesBurned: quantity,
      childReceived: preview[i],
      redeemed,
    };
  },
);
