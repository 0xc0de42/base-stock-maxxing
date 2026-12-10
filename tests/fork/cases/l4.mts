import { stringValue, recordValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { Addressable, Contract, ContractRunner, parseUnits } from "ethers";
import { expect } from "@playwright/test";
import abi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import { forkCase } from "./fixture.mts";
import { reviewWizard, wizardForm } from "./launch-wizard.mts";

await forkCase(
  "L4",
  "Review a routed portfolio and launch it through the wizard.",
  "The reviewed configuration matches one successful factory call and its registered receipt.",
  async (qa) => {
    const form = wizardForm(qa, "L4");
    const { tab, calls, submit, account } = await reviewWizard(qa, { form });
    const factory = new Contract(qa.manifest.contracts.factory, abi, qa.app);
    const cash = new Contract(
      qa.manifest.settlementToken,
      [
        "function balanceOf(address) view returns(uint256)",
        "function approve(address,uint256)",
      ],
      qa.app,
    );
    const before = await cash.balanceOf(account);
    await tab.screenshot({ path: path.join(qa.dir, "review.png") });
    const clicked = Date.now();
    await submit.click();
    await expect(
      tab.getByRole("heading", { name: form.symbol, exact: true }).first(),
    ).toBeVisible({ timeout: 180000 });
    const writes = calls.filter((c) => c.method === "eth_sendTransaction");
    assert.deepEqual(
      writes.map((c) => c.destination),
      [cash.target, factory.target],
    );
    const receipt = await qa.app!.getTransactionReceipt(
      present(writes[1].hash),
    );
    assert.equal(receipt?.status, 1);
    const tx = await qa.app!.getTransaction(present(writes[1].hash));
    const parsed = factory.interface.parseTransaction({ data: tx!.data });
    assert(
      ["createVaultWithQuote", "createVaultWithRoutes"].includes(parsed!.name),
    );
    const [basket, config, revenue, cap] = parsed!.args;
    assert.equal(config.name, form.name);
    assert.equal(config.symbol, form.symbol);
    assert.equal(config.seedShares, parseUnits(form.seed));
    assert.equal(revenue.accumulation, BigInt(form.acc) * 100n);
    assert.equal(revenue.retirement, BigInt(form.ret) * 100n);
    assert.deepEqual(
      [...basket.assets].map((a) => a.toLowerCase()).sort(),
      form.picks.map((p: { asset: string }) => p.asset.toLowerCase()).sort(),
    );
    const reviewedCap = parseUnits(
      stringValue(
        recordValue(qa.result.review)["Total USDC cost (maximum)"],
      ).split(" ")[0],
      6,
    );
    assert.equal(cap, reviewedCap);
    assert.deepEqual(
      [
        ...cash.interface.decodeFunctionData(
          "approve",
          present(writes[0].calldata),
        ),
      ],
      [factory.target, cap],
    );
    const fills = receipt.logs.filter(
      (log: { address: string | Addressable; topics: readonly string[] }) =>
        log.address === factory.target &&
        log.topics[0] ===
          factory.interface.getEvent("PortfolioLaunched")!.topicHash,
    );
    assert.equal(fills.length, 1);
    const { creator, token, vault, creatorShares } = factory.interface.parseLog(
      fills[0],
    )!.args;
    assert.equal(creator, account);
    const at = { blockTag: receipt.blockNumber };
    assert.equal(await factory.vaultOf(token, at), vault);
    assert(creatorShares >= config.minCreatorShares);
    const spent = before - (await cash.balanceOf(account, at));
    assert(spent > 0n && spent <= cap);
    Object.assign(qa.result, {
      token,
      vault,
      spent,
      account,
      block: receipt.blockNumber,
      blockHash: receipt.blockHash,
      transactions: writes,
      elapsedMs: Date.now() - clicked,
    });
    await tab.screenshot({ path: path.join(qa.dir, "confirmed.png") });
  },
);
