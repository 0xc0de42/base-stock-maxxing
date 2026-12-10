import { decodedEvent } from "../../helpers/event-log.cts";
import { present } from "../../../scripts/lib/values.cts";
import type { Page } from "@playwright/test";
import type { CreateForm } from "../../../frontend/src/fusion/core.ts";
import type { ActionRequest } from "../../../frontend/src/fusion/live/types.ts";
import type { WalletSentCall } from "./browser-wallet.mts";
import {
  recordValue,
  stringValue,
  addressValue,
} from "../../helpers/assert-values.cts";
import {
  issuance,
  issuanceVault,
  issuanceState,
  assertIssuance,
} from "./native-issuance.mts";
import assert from "node:assert/strict";
import path from "node:path";
import {
  Contract,
  Interface,
  formatUnits,
  getAddress,
  parseUnits,
  ZeroAddress,
  ContractRunner,
  Addressable,
} from "ethers";
import { expect } from "@playwright/test";
import factoryAbi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { reviewWizard, wizardForm } from "./launch-wizard.mts";
import { installWallet } from "./browser-wallet.mts";
import { FixtureManifest } from "./config.mts";
import { ForkContext } from "./fixture.mts";

export const TEST = "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC";
export const BANKR = "0x7da8dE695e6fC0A8e53e764108f613896912E9B2";
export const NOICE = "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69";
const tokenAbi = [
  "function balanceOf(address) view returns(uint256)",
  "function symbol() view returns(string)",
  "function decimals() view returns(uint8)",
  "function allowance(address,address) view returns(uint256)",
  "function transfer(address,uint256) returns(bool)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
];
export const tokenAt = (
  qa: { rpc: ContractRunner | null | undefined },
  address: string | Addressable,
) => new Contract(address, tokenAbi, qa.rpc);
export const vaultAt = (
  qa: { rpc: ContractRunner | null | undefined },
  address: string | Addressable,
) => new Contract(address, vaultAbi, qa.rpc);
export const factoryAt = (qa: ForkContext, manifest: FixtureManifest) =>
  new Contract(manifest.contracts.factory, factoryAbi, qa.rpc);
export const opposite = (qa: ForkContext) =>
  qa.deployments.find((d) => d.venue !== qa.manifest.venue);
export const weights = (first = TEST, second = BANKR) => [
  { asset: getAddress(first), weight: "65" },
  { asset: getAddress(second), weight: "35" },
];
export const progress = (qa: ForkContext) => (p: unknown) => {
  if (recordValue(p).hash) qa.result.transactions.push(p);
};

export function inputs(qa: ForkContext, id: string, picks = weights()) {
  const { form, funding } = qa.lib.demoPortfolio(0, 2, "ipfs://qa/{symbol}");
  Object.assign(form, {
    name: id + " " + qa.manifest.venue,
    symbol: id + qa.manifest.venue[0].toUpperCase(),
    picks,
    creatorShares: "100000",
    nav: "0.000000001",
    slippage: "1",
  });
  if (qa.manifest.venue === "bankr")
    Object.assign(funding, {
      reserveBudget: "0",
      minimumCreatorShares: "100000",
    });
  return { form, funding };
}

export async function prepareAction(
  qa: ForkContext,
  index: number,
  request: ActionRequest,
) {
  const backend = qa.backend(index),
    signer = await qa.signer(index);
  let plan = await backend.prepareAction(addressValue(signer.address), request);
  if (plan.simulation === "needs-approval") {
    await backend.approve(plan, progress(qa));
    plan = await backend.prepareAction(addressValue(signer.address), request);
  }
  assert.equal(plan.simulation, "passed", JSON.stringify(plan.blockers));
  return backend.execute(plan, progress(qa));
}

async function selectMixedBasket(tab: Page, form: CreateForm) {
  const table = tab.getByRole("table");
  const all = tab
    .getByRole("group", { name: "Vault assets" })
    .getByRole("button", { name: "All", exact: true });
  await all.click();
  for (const [i, { asset, weight }] of form.picks.entries()) {
    const search = tab.getByRole("textbox", {
      name: "Search assets",
      exact: true,
    });
    await search.fill(asset);
    const candidate = table
      .locator("tr")
      .filter({ has: tab.locator('[title="' + asset + '" i]') });
    await candidate.click();
    await expect(candidate).toHaveAttribute("aria-selected", "true");
    const input = tab.locator("#launch-weights").getByRole("textbox").nth(i);
    await input.fill(weight);
    await input.press("Enter");
  }
  await tab
    .getByRole("textbox", { name: "Search assets", exact: true })
    .fill("");
  await tab
    .getByRole("group", { name: "Vault assets" })
    .getByRole("button", { name: /^Selected/ })
    .click();
  await expect(table.locator('tbody tr[aria-selected="true"]')).toHaveCount(2);
}

async function casePage(qa: ForkContext) {
  const tab = await qa.page();
  if (qa.result.id === "MX1" && qa.manifest.venue === "bankr") {
    await tab.setViewportSize({ width: 390, height: 844 });
  }
  tab.on("response", async (response) => {
    if (
      !/\/api\/(clanker|bankr)\/prepare$/.test(new URL(response.url()).pathname)
    )
      return;
    const status = response.status();
    const entry: {
      status: number;
      venue: string;
      error?: unknown;
    } = { status, venue: new URL(response.url()).pathname.split("/")[2] };
    (qa.result.prepareRequests ??= []).push(entry);
    if (status >= 400) {
      const body = await response.json().catch(() => ({}));
      entry.error = body.error;
      console.error(
        "Native preparation failed",
        status,
        JSON.stringify(body.error),
      );
    }
  });
  if (qa.result.id === "MX1")
    await tab.context().tracing.start({ screenshots: true, snapshots: true });
  qa.result.viewport = tab.viewportSize();
  return tab;
}

function observeReceipt(qa: ForkContext) {
  return async (request: WalletSentCall) => {
    // A local node can return the hash while the block is still being constructed.
    await expect
      .poll(
        async () => {
          const receipt = await qa.rpc.send("eth_getTransactionReceipt", [
            request.hash,
          ]);
          return receipt?.status;
        },
        { intervals: [50, 100, 250], timeout: 60000 },
      )
      .toBe("0x1");
    request.receiptObservedAtMs = Date.now();
  };
}

export async function wizardLaunch(
  qa: ForkContext,
  id: string,
  switchVenue = false,
) {
  const form = {
    ...wizardForm(qa, id),
    picks: weights(),
    symbol: id + qa.manifest.venue[0].toUpperCase(),
  };
  const initialVenue = switchVenue ? opposite(qa)!.venue : qa.manifest.venue;
  const wizardTab = await casePage(qa);
  const { tab, account, calls, submit } = await reviewWizard(
    { ...qa, page: () => Promise.resolve(wizardTab) },
    {
      form,
      initialVenue,
      configureBasket: id === "MX1" ? selectMixedBasket : undefined,
    },
    { afterSend: observeReceipt(qa) },
  ).catch(async (error) => {
    qa.result.wizardText = (await wizardTab.locator("body").innerText()).slice(
      -6000,
    );
    await wizardTab.screenshot({
      path: path.join(qa.dir, "wizard-failure.png"),
    });
    throw error;
  });
  const cash = tokenAt(qa, qa.manifest.settlementToken),
    registry = factoryAt(qa, qa.manifest);
  const before = await cash.balanceOf(account);
  await tab.screenshot({ path: path.join(qa.dir, "launch-review.png") });
  const started = Date.now();
  await submit.click();
  await expect
    .poll(
      () =>
        calls.filter(
          (c) => c.receiptObservedAtMs && c.destination === registry.target,
        ).length,
      {
        timeout: 180000,
        message: "Wizard should submit one creation to selected factory",
      },
    )
    .toBe(1);
  const writes = calls.filter((c) => c.hash),
    receipt = await qa.rpc.getTransactionReceipt(present(writes.at(-1)!.hash));
  assert.equal(receipt!.status, 1);
  assert.equal(receipt!.to, registry.target);
  const tx = await qa.rpc.getTransaction(receipt!.hash);
  const { args, name } = present(
    registry.interface.parseTransaction({ data: tx!.data }),
  );
  assert.equal(name, "createVaultWithRoutes");
  const [basket, config, , cap] = args;
  assert.equal(config.symbol, form.symbol);
  assert.deepEqual(
    [...basket.assets].map(getAddress).sort(),
    form.picks.map((p: { asset: string }) => getAddress(p.asset)).sort(),
  );
  const events = receipt!.logs.filter(
    (l: { address: string | Addressable; topics: readonly string[] }) =>
      l.address === registry.target &&
      l.topics[0] ===
        registry.interface.getEvent("PortfolioLaunched")!.topicHash,
  );
  assert.equal(events.length, 1);
  const { vault, token, creator } = registry.interface.parseLog(
    events[0],
  )!.args;
  await expect(tab.getByText(vault, { exact: true }).first())
    .toBeVisible({ timeout: 90000 })
    .catch(async (error) => {
      qa.result.wizardText = (await tab.locator("body").innerText()).slice(
        -6000,
      );
      qa.result.creationPrompts = writes;
      await tab.screenshot({
        path: path.join(qa.dir, "post-launch-failure.png"),
      });
      if (id === "MX1")
        await tab
          .context()
          .tracing.stop({ path: path.join(qa.dir, "launch-trace.zip") });
      throw error;
    });
  const visibleAt = Date.now();
  if (id === "MX1")
    await tab
      .context()
      .tracing.stop({ path: path.join(qa.dir, "launch-trace.zip") });
  const at = { blockTag: receipt!.blockNumber };
  assert.equal(creator, account);
  assert.equal(await registry.vaultOf(token, at), vault);
  assert.equal(
    await factoryAt(qa, present(opposite(qa))).vaultOf(token, at),
    ZeroAddress,
  );
  const recorded = vaultAt(qa, vault);
  for (const [i, a] of Array.from(basket.assets).entries()) {
    assert.equal(
      await recorded.collateralBalance(stringValue(a), at),
      basket.amounts[i],
    );
    assert.equal(
      await tokenAt(qa, stringValue(a)).balanceOf(vault, at),
      basket.amounts[i],
    );
  }
  const spent = before - (await cash.balanceOf(account, at));
  assert(spent > 0n && spent <= cap);
  qa.result.creation = {
    factory: registry.target,
    account,
    token,
    vault,
    cap,
    spent,
    unused: cap - spent,
    assets: [...basket.assets],
    amounts: [...basket.amounts],
    symbol: form.symbol,
    hash: receipt!.hash,
    block: receipt!.blockNumber,
    blockHash: receipt!.blockHash,
    prompts: writes,
    clickToWalletMs: writes[0].requestedAtMs - started,
    receiptToVisibleMs: visibleAt - writes.at(-1)!.receiptObservedAtMs!,
    elapsedMs: visibleAt - started,
    initialVenue,
  };
  return { tab, token, symbol: form.symbol, vault };
}

export async function buyRow(
  qa: ForkContext,
  owner: FixtureManifest,
  token: unknown,
  selectedVenue?: string,
) {
  const tab = await casePage(qa);
  const issueVault = await issuanceVault(owner, qa.rpc, stringValue(token));
  const { account, calls } = await installWallet(
    tab,
    qa,
    3,
    [issueVault.target, owner.settlementToken],
    {
      connected: false,
      afterSend: observeReceipt(qa),
    },
  );
  await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
  if (selectedVenue) {
    await tab
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    const venue = tab
      .getByRole("group", { name: "Launch venue" })
      .getByRole("button", {
        name: selectedVenue === "bankr" ? "Bankr" : "Clanker",
        exact: true,
      });
    await venue.click();
    await expect(venue).toHaveAttribute("aria-pressed", "true");
    await tab
      .getByRole("button", { name: "Markets", exact: true })
      .first()
      .click();
  }
  const share = tokenAt(qa, stringValue(token)),
    cash = tokenAt(qa, owner.settlementToken);
  const symbol = await share.symbol(),
    buy = tab
      .locator("#markets")
      .getByRole("button", { name: `Buy ${symbol} · 10`, exact: true });
  const row = buy.locator("xpath=ancestor::li");
  await expect(buy).toBeVisible({ timeout: 90000 });
  const before = {
    shares: await share.balanceOf(account),
    cash: await cash.balanceOf(account),
  };
  const initialIssuance = await issuanceState(
    issueVault,
    await qa.rpc.getBlockNumber(),
  );
  const config = await issueVault.revenueConfig();
  const pendingRevenue = await issueVault.unclaimedRevenue();
  const collectFirst =
    pendingRevenue > 0n && config.accumulation + config.retirement > 0n;
  await row.evaluate((el: HTMLElement) => {
    window.__mxRow = el;
  });
  const started = Date.now();
  await buy.click();
  await expect(row.getByRole("status")).toContainText(
    /Issued .*Confirmed in block/,
    { timeout: 120000 },
  );
  const visibleAt = Date.now();
  const writes = calls.filter((c) => c.hash);
  assert.deepEqual(
    writes.map((c) => c.destination),
    collectFirst
      ? [issueVault.target, cash.target, issueVault.target]
      : [cash.target, issueVault.target],
  );
  if (collectFirst) {
    assert.equal(
      issuance.parseTransaction({ data: present(writes[0].calldata) })!.name,
      "claimRevenue",
    );
    const collection = await qa.rpc.getTransactionReceipt(
      present(writes[0].hash),
    );
    assert.equal(collection!.status, 1);
    assert.equal(
      await cash.balanceOf(account, { blockTag: collection!.blockNumber }),
      before.cash,
    );
    assert.equal(
      await issueVault.unclaimedRevenue({ blockTag: collection!.blockNumber }),
      0n,
    );
    qa.result.feeCollection = {
      hash: collection!.hash,
      pendingRevenue,
      gasUsed: collection!.gasUsed,
      buyerUsdcSpent: 0n,
    };
  }
  const rc = await qa.rpc.getTransactionReceipt(present(writes.at(-1)!.hash));
  assert.equal(rc!.status, 1);
  const ordered = issuance.decodeFunctionData(
    "depositQuote",
    present(writes.at(-1)!.calldata),
  );
  assert.equal(ordered.maxQuote, parseUnits("10", 6));
  const fills = rc!.logs.filter(
    (l: { address: string | Addressable; topics: readonly string[] }) =>
      l.address === issueVault.target &&
      l.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
  );
  assert.equal(fills.length, 1);
  const fill = issuance.parseLog(fills[0])!.args;
  const at = { blockTag: rc!.blockNumber };
  assert.equal(fill.holder, account);
  assert(fill.shares >= ordered.shares && ordered.shares > 0n);
  assert(fill.spent > 0n && fill.spent <= parseUnits("10", 6));
  assert.equal(fill.shares, ordered.shares);
  assertIssuance(
    initialIssuance,
    await issuanceState(issueVault, rc!.blockNumber),
    fill.shares,
  );
  assert.equal(before.cash - (await cash.balanceOf(account, at)), fill.spent);
  assert.equal(
    (await share.balanceOf(account, at)) - before.shares,
    fill.shares,
  );
  await expect
    .poll(async () => Number(await row.getAttribute("data-market-block")), {
      timeout: 60000,
    })
    .toBeGreaterThanOrEqual(rc!.blockNumber);
  assert(await row.evaluate((el: HTMLElement) => window.__mxRow === el));
  await row.screenshot({ path: path.join(qa.dir, "quick-buy.png") });
  if (!selectedVenue) {
    const balance = await share.balanceOf(account, at);
    await tab
      .locator("#markets")
      .getByRole("button", { name: /My holdings/i })
      .click();
    const held = tab.locator("#markets").getByRole("button", {
      name:
        formatUnits(balance, await share.decimals()).replace(/\.0$/, "") +
        " " +
        symbol,
      exact: true,
    });
    await expect(held).toBeVisible({ timeout: 60000 });
    await held.screenshot({ path: path.join(qa.dir, "buyer-holdings.png") });
  }
  if (qa.result.id === "MX1")
    await tab
      .context()
      .tracing.stop({ path: path.join(qa.dir, "first-buy-trace.zip") });
  qa.result.buy = {
    token,
    account,
    minimum: ordered.shares,
    selectedVenue,
    owner: owner.venue,
    spender: rc!.to,
    hash: rc!.hash,
    block: rc!.blockNumber,
    blockHash: rc!.blockHash,
    spent: fill.spent,
    received: fill.shares,
    prompts: writes,
    clickToWalletMs:
      calls.find(
        (c) => c.method === "eth_requestAccounts" && c.requestedAtMs >= started,
      )!.requestedAtMs - started,
    receiptToVisibleMs: visibleAt - writes.at(-1)!.receiptObservedAtMs!,
    elapsedMs: visibleAt - started,
  };
}

export async function registeredMarket(
  qa: ForkContext,
  manifest: FixtureManifest,
) {
  const registry = factoryAt(qa, manifest);
  const entries = await registry.queryFilter(
    registry.filters.PortfolioLaunched(),
    manifest.deploymentBlock,
  );
  assert(
    entries.length > 0,
    "Seed a registered portfolio on " + manifest.venue,
  );
  const { token, vault } = decodedEvent(entries[0]).args;
  assert.equal(await registry.vaultOf(token), vault);
  return { token, vault };
}
