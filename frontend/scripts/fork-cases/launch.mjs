import assert from "node:assert/strict";

// Override form/funding fields for a case while keeping the native planner,
// exact approvals, funded re-simulation and receipt checks shared with the UI.
export async function launchFixture(qa, { form = {}, funding = {}, account = 2 } = {}) {
  const defaults = qa.lib.demoPortfolio(0, 2, "ipfs://local-integration-fixture/{symbol}");
  const fields = { ...defaults.form, ...form };
  const terms = { ...defaults.funding, ...funding };
  const creator = (await qa.signer(account)).address;
  const backend = qa.backend(account);
  let review = await qa.lib.prepareOriginalLaunch(backend, creator, fields, terms);
  const progress = event => { if (event.hash) qa.result.transactions.push(event); };
  if (review.plan.simulation === "needs-approval") review = await qa.lib.reprepareApprovedLaunch(backend, review, progress);
  assert.equal(review.plan.simulation, "passed", JSON.stringify(review.plan.blockers));
  const launch = await backend.executeLaunch(review.plan, progress);
  await qa.lib.verifyOriginalLaunch(backend, review.plan, launch);
  return { launch, review, creator, backend };
}

export async function launchRewardFixture(qa) {
  const { launch } = await launchFixture(qa, { form: { name: "QA Revenue Basket", symbol: "QAREV",
    dividends: "50", acc: "15", ret: "10", minHold: "0.001", minStrategy: "0.000001" } });
  const holder = (await qa.signer(3)).address;
  const fills = [];
  // The second trade accrues fees while #3 already holds eligible shares.
  for (let i = 0; i < 2; i++) {
    fills.push(await qa.lib.runQuickBuy(qa.backend(3), { account: holder, token: launch.createdToken,
      amountIn: 1000000n, slippageBps: 100 }, event => { if (event.hash) qa.result.transactions.push(event); }));
  }
  return { token: launch.createdToken, vault: launch.createdVault, holder, fills };
}

// A owns a routed basket, and B holds A shares. Creator #2 already receives A
// shares at launch so B can fund its reviewed quantity in kind without a swap.
export async function launchNestedFixture(qa) {
  const child = await launchFixture(qa, { form: { name: "QA Child Portfolio", symbol: "QACHILD",
    buyTax: "1", sellTax: "1", acc: "50", minStrategy: "0.000001" } });
  const parent = await launchFixture(qa, { form: { name: "QA Parent Portfolio", symbol: "QAPARENT",
    picks: [{ asset: child.launch.createdToken, weight: "100" }] }, funding: { mode: "inKind" } });
  return { child, parent };
}
