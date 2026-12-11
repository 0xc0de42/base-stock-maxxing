import { activityKey } from "../../../frontend/src/fusion/live/activity.ts";
import { journalScope } from "../../../frontend/src/fusion/live/journal.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import type { TransactionReceipt } from "ethers";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { BytesLike, Contract } from "ethers";
import { expect } from "@playwright/test";
import abi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import { forkCase } from "./fixture.mts";
import { reviewWizard, wizardForm } from "./launch-wizard.mts";

await forkCase(
  "L3",
  "Consume the creator's USDC after the approval is mined and before funded simulation.",
  "The wizard reports the funding failure and preserves the approval. No launch is submitted or registered.",
  async (qa) => {
    const creator = await qa.signer(2);
    const cash = new Contract(
      qa.manifest.settlementToken,
      [
        "function approve(address,uint256)",
        "function balanceOf(address) view returns(uint256)",
        "function transfer(address,uint256) returns(bool)",
        "function allowance(address,address) view returns(uint256)",
      ],
      creator,
    );
    const registry = new Contract(qa.manifest.contracts.factory, abi, qa.rpc);
    const recipient = await qa.signer(4);
    const start = await qa.rpc.getBlockNumber();
    let approval!: TransactionReceipt;
    let cap: bigint | undefined;
    const afterSend = async (request: {
      destination: unknown;
      calldata: BytesLike;
      hash: string;
    }) => {
      assert.equal(request.destination, cash.target);
      const [spender, value] = cash.interface.decodeFunctionData(
        "approve",
        request.calldata,
      );
      cap = value;
      assert.equal(spender, registry.target);
      approval = present(
        await qa.rpc.waitForTransaction(request.hash, 1, 30000),
      );
      assert.equal(approval!.status, 1);
      const balance = await cash.balanceOf(creator.address);
      assert(balance >= present(cap));
      const transfer = await (
        await cash.transfer(recipient.address, balance)
      ).wait();
      assert.equal(transfer.status, 1);
      qa.result.invalidation = {
        hash: transfer.hash,
        amount: balance,
        recipient: recipient.address,
      };
    };
    const { tab, calls, submit } = await reviewWizard(
      qa,
      { form: wizardForm(qa, "L3") },
      { afterSend },
    );
    await submit.click();
    await expect(
      tab.getByText(
        /Insufficient USDC balance for the reviewed maximum input/i,
      ),
    ).toBeVisible({ timeout: 150000 });
    const writes = calls.filter((c) => c.method === "eth_sendTransaction");
    assert.deepEqual(
      writes.map((c) => c.hash),
      [approval!.hash],
    );
    assert.equal(await cash.allowance(creator.address, registry.target), cap);
    const registrations = await registry.queryFilter(
      registry.filters.PortfolioLaunched(creator.address),
      start + 1,
    );
    assert.equal(registrations.length, 0);
    await tab.screenshot({ path: path.join(qa.dir, "blocked-review.png") });
    const activity = await tab.evaluate(
      ({ key, hash }) =>
        (JSON.parse(localStorage.getItem(key) || "{}").transactions || []).some(
          (entry: { hash?: string; kind?: string; status?: string }) =>
            entry.hash === hash &&
            entry.kind === "approval" &&
            entry.status === "confirmed",
        ),
      {
        key: activityKey(await journalScope({ manifest: qa.manifest, provider: qa.rpc }, asAddress(creator.address))),
        hash: approval!.hash,
      },
    );
    assert(
      activity,
      "Expected a confirmed approval in activity after funded simulation failed",
    );
    Object.assign(qa.result, {
      transactions: writes,
      approvalBlock: approval!.blockNumber,
      cap,
      launchEvents: registrations.length,
    });
  },
);
