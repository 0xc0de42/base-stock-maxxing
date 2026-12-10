import { recordValue, addressValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { parseUnits } from "ethers";
import { forkCase } from "./fixture.mts";
import { installWallet } from "./browser-wallet.mts";
import {
  BANKR,
  TEST,
  factoryAt,
  inputs,
  progress,
  tokenAt,
  weights,
} from "./mixed.mts";

await forkCase(
  "MX5",
  "Reject an unsupported constituent, move a valid leg past its approved cap, restore and retry.",
  "The picker identifies the unsupported leg. Failed creation leaves balances and registries intact. One corrected launch succeeds.",
  async (qa) => {
    const backend = qa.backend(2),
      creator = (await qa.signer(2)).address,
      mover = (await qa.signer(3)).address;
    const { form, funding } = inputs(qa, "MX5");
    const badToken = "0x000000000000000000000000000000000000dEaD";
    const tab = await qa.page(),
      wallet = await installWallet(tab, qa, 2, []);
    const factories = qa.deployments
      .map((d: { contracts: { factory: string } }) =>
        d.contracts.factory.toLowerCase(),
      )
      .sort()
      .join(",");
    const key = [
      "fusion.launch.draft.v1",
      qa.manifest.chainId,
      factories,
      creator.toLowerCase(),
      qa.manifest.chainId,
    ].join(":");
    await tab.addInitScript(
      ({ key, draft }) =>
        localStorage.setItem(
          key,
          JSON.stringify({ form: draft, symbolEdited: true }),
        ),
      { key, draft: { ...form, picks: weights(TEST, badToken) } },
    );
    await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
    await tab
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    const venue = qa.manifest.venue === "bankr" ? "Bankr" : "Clanker";
    await tab
      .getByRole("group", { name: "Launch venue" })
      .getByRole("button", { name: venue, exact: true })
      .click();
    await tab.getByRole("button", { name: /^02 / }).click();
    const bad = tab
      .getByRole("list", { name: "Selected asset funding routes" })
      .getByRole("listitem")
      .filter({ hasText: badToken });
    await expect(bad).toContainText(
      /no (?:deployed |token )?code|no .*token|unable|missing|invalid|no contract|could not decode/i,
      { timeout: 90000 },
    );
    await expect(tab.getByRole("button", { name: /^03 / })).toBeDisabled();
    qa.result.picker = {
      asset: badToken,
      reason: await bad.innerText(),
      writes: wallet.calls.filter((c) => c.hash),
    };
    assert.equal(
      recordValue(recordValue(recordValue(qa.result).picker).writes).length,
      0,
    );
    await bad.screenshot({ path: path.join(qa.dir, "unsupported.png") });
    await tab.close();

    form.slippage = "0.5";
    let review = await qa.lib.prepareOriginalLaunch(
      backend,
      addressValue(creator),
      form,
      funding,
    );
    if (review.plan.simulation === "needs-approval")
      review = await qa.lib.reprepareApprovedLaunch(
        backend,
        review,
        progress(qa),
      );
    assert.equal(
      review.plan.simulation,
      "passed",
      JSON.stringify(review.plan.blockers),
    );
    const vault = review.plan.nativePlan!.predictedVault,
      token = review.plan.nativePlan!.predictedToken;
    const registry = factoryAt(qa, qa.manifest);
    const watched = [qa.manifest.settlementToken, TEST, BANKR].map((a) =>
      tokenAt(qa, a),
    );
    const state = async () => ({
      vaultCode: await qa.rpc.getCode(vault),
      registered: await registry.isVault(vault),
      bound: await registry.vaultOf(token),
      nonce: await qa.rpc.getTransactionCount(creator),
      allowance: await watched[0].allowance(creator, registry.target),
      balances: await Promise.all(
        watched.flatMap((t) =>
          [creator, vault, registry.target, qa.manifest.contracts.executor].map(
            (a) => t.balanceOf(a),
          ),
        ),
      ),
    });
    const saved = await qa.rpc.send("evm_snapshot", []);
    try {
      const move = await qa.lib.runQuickBuy(
        qa.backend(3),
        {
          account: addressValue(mover),
          token: BANKR,
          amountIn: parseUnits("100", 6),
          slippageBps: 100,
        },
        progress(qa),
      );
      const before = await state();
      await assert.rejects(
        qa.rpc.call({ ...review.plan.transaction, from: creator }),
        (e) =>
          (e && typeof e === "object" && "code" in e ? e.code : undefined) ===
          "CALL_EXCEPTION",
        "The moved pool must make the signed creation exceed its cap",
      );
      await assert.rejects(backend.executeLaunch(review.plan, progress(qa)));
      assert.deepEqual(await state(), before);
      qa.result.blocked = {
        cap: review.draft.maxQuote,
        reviewBlock: review.block,
        priceMove: move,
        before,
      };
    } finally {
      assert.equal(await qa.rpc.send("evm_revert", [saved]), true);
    }
    const launch = await backend.executeLaunch(review.plan, progress(qa));
    await qa.lib.verifyOriginalLaunch(backend, review.plan, launch);
    qa.result.corrected = launch;
  },
);
