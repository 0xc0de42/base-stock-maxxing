import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { forkCase } from "./fixture.mts";
import { runHolderClaim } from "./holder-claim.mts";

await forkCase(
  "R3",
  "Attempt a second holder reward claim immediately after the first payout.",
  "Market detail explains the zero entitlement and prevents a second signature. The holder balance and payout count stay unchanged.",
  async (qa) => {
    const { tab, panel, calls, holder, earned, reward, receipt, payoutFilter } =
      await runHolderClaim(qa);
    const prepare = panel.getByRole("button", {
      name: "Prepare review",
      exact: true,
    });
    const confirm = panel.getByRole("button", {
      name: "Confirm transaction",
      exact: true,
    });
    const reason = panel.getByText(
      "This wallet has no claimable holder rewards.",
      { exact: true },
    );
    const signing = () =>
      calls.filter((call) =>
        /sendTransaction|sign|sendCalls/i.test(call.method),
      );
    async function readState() {
      const block = await qa.app.getBlock("latest");
      const at = { blockTag: block!.number };
      const [claimableRaw, beneficiaryBalanceRaw, payouts] = await Promise.all([
        earned(holder, at),
        reward.balanceOf(holder, at),
        reward.queryFilter(payoutFilter, receipt.blockNumber, block!.number),
      ]);
      return {
        block: block!.number,
        blockHash: block!.hash,
        claimableRaw,
        beneficiaryBalanceRaw,
        payoutCount: payouts.length,
      };
    }
    type State = Awaited<ReturnType<typeof readState>>;
    const repeat: {
      holder: string;
      priorClaimHash: string;
      before?: State;
      after?: State;
      walletRequestsBefore?: number;
      signingRequestsBefore?: number;
      walletRequestsAfter?: number;
      signingRequestsAfter?: number;
      reason?: string;
      confirmationAvailable?: boolean;
      pageErrors?: unknown;
      walletWrites?: ReturnType<typeof signing>;
    } = (qa.result.repeatClaim = { holder, priorClaimHash: receipt.hash });
    const errors: unknown = [];
    tab.on("pageerror", (error) => arrayValue(errors).push(error.message));
    try {
      await expect(reason).toBeVisible();
      await expect(prepare).toBeDisabled();
      repeat.before = await readState();
      assert.equal(repeat.before.blockHash, receipt.blockHash);
      assert.equal(repeat.before.claimableRaw, 0n);
      assert.equal(
        repeat.before.beneficiaryBalanceRaw,
        recordValue(recordValue(recordValue(qa.result).claim).after)
          .beneficiaryBalanceRaw,
      );
      assert.equal(repeat.before.payoutCount, 1);
      repeat.walletRequestsBefore = calls.length;
      repeat.signingRequestsBefore = signing().length;
      assert.equal(repeat.signingRequestsBefore, 1);

      // Send a real pointer click to the disabled control. Chromium enforces the fieldset's disabled state.
      await prepare.click({ force: true });
      await expect(reason).toBeVisible();
      await expect(prepare).toBeDisabled();
      await expect(confirm).toHaveCount(0);
      repeat.reason = await reason.innerText();
      repeat.confirmationAvailable = (await confirm.count()) > 0;
      await panel.screenshot({
        path: path.join(qa.dir, "repeat-claim-blocked.png"),
      });
      repeat.after = await readState();
      repeat.walletRequestsAfter = calls.length;
      repeat.signingRequestsAfter = signing().length;
      assert.deepEqual(repeat.after, repeat.before);
      assert.equal(repeat.signingRequestsAfter, repeat.signingRequestsBefore);
      assert.equal(repeat.walletRequestsAfter, repeat.walletRequestsBefore);
      assert.deepEqual(errors, []);
    } catch (error) {
      repeat.pageErrors = errors;
      repeat.walletWrites = signing();
      await tab
        .screenshot({
          path: path.join(qa.dir, "repeat-claim-failure.png"),
          timeout: 5000,
        })
        .catch(() => {});
      throw error;
    }
  },
);
