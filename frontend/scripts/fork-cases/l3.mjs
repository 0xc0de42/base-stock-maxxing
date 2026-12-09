import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Contract, ZeroAddress, getAddress, keccak256, toQuantity } from "ethers";
import factoryAbi from "../../src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import { forkCase } from "./fixture.mjs";
import { installWallet } from "./browser-wallet.mjs";

const symbol = "L3FAIL";
const cashAbi = ["function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)",
  "function transfer(address,uint256) returns(bool)", "function approve(address,uint256) returns(bool)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)"];

await forkCase("L3", "Mine the launch approval, then consume the creator's USDC before the funded review.",
  "The review reports insufficient USDC, the approval stays visible in wallet activity, and no launch signature, registry entry, launch event or new market appears.",
  async qa => {
    const { rpc, app, manifest, result, origin, dir } = qa;
    const tab = await qa.page();
    const cash = new Contract(manifest.settlementToken, cashAbi, rpc);
    const registry = new Contract(manifest.contracts.factory, factoryAbi, app);
    const { account, calls } = await installWallet(tab, qa, 2, [cash.target]);
    const recipient = (await qa.signer(4)).address;
    const { form, funding } = qa.lib.demoPortfolio(0, 2, "ipfs://local-integration-fixture/L3FAIL");
    Object.assign(form, { name: "L3 failed funded review", symbol });
    Object.assign(result, { account, chainId: manifest.chainId, settlementToken: cash.target, factory: registry.target });
    await tab.addInitScript(({ scope, form, funding }) => {
      localStorage.setItem(`fusion.launch.draft.v1:${scope}:31337`, JSON.stringify({ form, symbolEdited: true }));
      localStorage.setItem(`fusion:launch-funding:v1:${scope}`, JSON.stringify(funding));
    }, { scope: [manifest.chainId, registry.target.toLowerCase(), account.toLowerCase()].join(":"), form, funding });
    await tab.route("**/api/assets?**", route => route.fulfill({ json: { assets: [], nextCursor: null } }));
    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const head = await rpc.getBlockNumber();
    const snapshot = tab.locator("[data-live-block]");
    await expect(snapshot).toHaveAttribute("data-live-block", String(head), { timeout: 60000 });
    const markets = tab.locator('#markets button[aria-label^="Open "]');
    const marketNames = () => markets.evaluateAll(buttons => buttons.map(button => button.ariaLabel).sort());
    await expect(markets.first()).toBeVisible();
    const beforeMarkets = await marketNames();
    assert(!beforeMarkets.includes(`Open ${symbol}`));
    await tab.getByRole("button", { name: "Launch a market", exact: true }).first().click();
    await expect(tab.locator("#fusion-create-name")).toHaveValue(form.name);
    await tab.getByRole("button", { name: /\d+ Review & launch/i }).click();
    const prepare = tab.getByRole("button", { name: "Prepare launch review" });
    const approve = tab.getByRole("button", { name: "Approve bounded amounts and reprepare" });
    const confirm = tab.getByRole("button", { name: "Confirm reviewed launch" });
    const prepareResponse = () => tab.waitForResponse(r => new URL(r.url()).pathname === "/api/clanker/prepare", { timeout: 90000 });
    let native;
    for (let attempt = 1; ; attempt++) {
      const [response] = await Promise.all([prepareResponse(), prepare.click()]);
      const body = await response.json();
      if (response.ok()) { native = body.plan; break; }
      assert(attempt < 4 && ["SALT_SEARCH_EXHAUSTED", "CLANKER_LIMIT"].includes(body.error?.code), JSON.stringify(body.error));
      if (body.error.code === "CLANKER_LIMIT") await new Promise(resolve => setTimeout(resolve, 60000));
    }
    await expect(approve).toBeEnabled({ timeout: 60000 });
    await expect(confirm).toHaveCount(0);
    await expect(tab.getByText(/Simulation needs-approval/)).toBeVisible();
    const { predictedVault, predictedToken, details } = native;
    const unsigned = details.unsignedTransaction;
    assert.equal(getAddress(unsigned.to), registry.target);
    assert.equal(getAddress(unsigned.from), account);
    const decoded = registry.interface.decodeFunctionData("createVaultWithQuote", unsigned.data);
    const cap = decoded.maxQuote;
    const call = { from: account, to: registry.target, data: unsigned.data, value: toQuantity(unsigned.value) };
    const registryAt = async block => ({ vaultOfToken: await registry.vaultOf(predictedToken, { blockTag: block }),
      isVault: await registry.isVault(predictedVault, { blockTag: block }) });
    const empty = { vaultOfToken: ZeroAddress, isVault: false };
    assert.deepEqual(await registryAt(head), empty);
    result.review = { pricingBlock: native.block, predictedVault, predictedToken, maxQuoteRaw: cap,
      calldataHash: keccak256(unsigned.data), launchValue: unsigned.value, simulation: "needs-approval" };

    // Hold the post-approval planner request until the independent transfer is mined.
    // The UI still receives the real planner response and reads the real new state.
    let approval, transfer;
    await tab.route("**/api/clanker/prepare", async route => {
      try {
        const writes = calls.filter(c => c.method === "eth_sendTransaction");
        assert.equal(writes.length, 1);
        const [request] = writes;
        assert.equal(request.destination, cash.target);
        const [spender, amount] = cash.interface.decodeFunctionData("approve", request.calldata);
        assert.equal(spender, registry.target);
        assert.equal(amount, cap);
        approval = await rpc.getTransactionReceipt(request.hash);
        assert.equal(approval.status, 1);
        const log = approval.logs.find(log => log.address === cash.target && log.topics[0] === cash.interface.getEvent("Approval").topicHash);
        assert(log);
        assert.deepEqual([...cash.interface.parseLog(log).args], [account, registry.target, cap]);
        const at = { blockTag: approval.blockNumber };
        const balance = await cash.balanceOf(account, at);
        assert(balance >= cap);
        assert.equal(await cash.allowance(account, registry.target, at), cap);
        const funded = await rpc.send("eth_call", [call, toQuantity(approval.blockNumber)]);
        assert.equal(registry.interface.decodeFunctionResult("createVaultWithQuote", funded)[0], predictedVault);
        result.transactions.push({ ...request, action: "Launch approval", receiptBlock: approval.blockNumber,
          blockHash: approval.blockHash, status: approval.status, gasFeeWei: approval.fee, spender, approvedAmountRaw: cap });
        transfer = await (await cash.connect(await qa.signer(2)).transfer(recipient, balance)).wait();
        assert.equal(transfer.status, 1);
        assert(transfer.blockNumber > approval.blockNumber);
        assert.equal(await cash.balanceOf(account, { blockTag: transfer.blockNumber }), 0n);
        assert.equal(await cash.allowance(account, registry.target, { blockTag: transfer.blockNumber }), cap);
        result.balanceChange = { action: "Fixture USDC transfer", from: account, recipient, amountRaw: balance,
          afterRaw: 0n, allowanceRaw: cap, hash: transfer.hash, block: transfer.blockNumber,
          blockHash: transfer.blockHash, status: transfer.status, gasFeeWei: transfer.fee };
        await assert.rejects(rpc.call({ ...call, blockTag: transfer.blockNumber }), error => {
          assert.equal(error.code, "CALL_EXCEPTION");
          result.fundedCalls = { before: { block: approval.blockNumber, returnedVault: predictedVault },
            after: { block: transfer.blockNumber, error: error.shortMessage, revertData: error.data } };
          return true;
        });
        await route.continue();
      } catch (error) {
        result.invalidationError = String(error);
        await route.abort();
      }
    }, { times: 1 });
    await approve.click();
    const failure = tab.getByText(/Insufficient USDC balance for the reviewed maximum input/);
    await expect(failure).toBeVisible({ timeout: 60000 });
    await expect(tab.getByText(`Simulation blocked · block ${transfer.blockNumber}`)).toBeVisible();
    await expect(tab.getByText(/Wallet funding .* approved$/)).toBeVisible();
    await expect(confirm).toHaveCount(0);
    await failure.scrollIntoViewIfNeeded();
    await tab.screenshot({ path: path.join(dir, "blocked-review.png") });
    result.failure = await failure.innerText();
    await tab.reload({ waitUntil: "domcontentloaded" });
    await expect(snapshot).toHaveAttribute("data-live-block", String(transfer.blockNumber), { timeout: 60000 });
    await expect(markets.first()).toBeVisible();
    const afterMarkets = await marketNames();
    assert.deepEqual(afterMarkets, beforeMarkets);
    await tab.getByRole("button", { name: /My holdings/i }).first().click();
    const activity = tab.getByText(`approval · ${approval.hash} · confirmed`, { exact: true });
    await expect(activity).toBeVisible();
    await expect(tab.getByText(/^create · 0x/)).toHaveCount(0);
    await activity.scrollIntoViewIfNeeded();
    await tab.screenshot({ path: path.join(dir, "confirmed-approval.png") });
    const logs = await app.getLogs({ address: registry.target, topics: [registry.interface.getEvent("PortfolioLaunched").topicHash],
      fromBlock: head + 1, toBlock: transfer.blockNumber });
    assert.equal(logs.length, 0);
    const registryAfter = await registryAt(transfer.blockNumber);
    assert.deepEqual(registryAfter, empty);
    const writes = calls.filter(c => /sendTransaction|sign|sendCalls/i.test(c.method));
    assert.deepEqual(writes.map(c => c.hash), [approval.hash]);
    result.actual = { activity: await activity.innerText(), launchSigningRequests: 0, launchEvents: logs.length,
      registryBefore: empty, registryAfter, marketBlocks: [head, transfer.blockNumber], beforeMarkets, afterMarkets };
  });
