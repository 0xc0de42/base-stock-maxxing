import { ok, type Result } from "@fusion/catalog-contracts";
import { Contract, type Signer } from "ethers";
import { trackedTransaction } from "../live/recovery";
import { trackedValue } from "../live/stepFailure";
import { strategyReview } from "../live/strategyReview";
import type { BlockRef, QuickBuyProgress } from "../live/types";
import { sameAddress } from "../live/units";
import { INDEX_ERC20_ABI, INDEX_VAULT_ABI } from "./abi";
import type { IndexQuote } from "./types";

import type { QuoteContext } from "./quoteContext";
import type { ReadyCall, Submittable } from "./quoteReview";
import { checkEconomics, checkFunding, refuseAllowance, refuseReview, verifyCall } from "./quoteReview";
import { acceptedInput, vaultInterface } from "./quoteTerms";
/** Repeats the checks right before a prompt. A launch or a strategy trade also needs the same head as before.
 * The answer is whether the allowance already covers the reviewed maximum. */
async function checkAgain(
  ctx: QuoteContext,
  q: IndexQuote,
  signer: Signer,
  checked: BlockRef,
): Promise<Submittable<boolean>> {
  const head = await ctx.client.checkQuote(q, signer);
  if (head.kind === "error") return head;
  if ((q.kind === "create" || ctx.client.manifest.executionVersion === 6) && head.value.hash !== checked.hash)
    return refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.");
  return checkFunding(ctx, q, signer, head.value);
}

/** Every check of the quote, the approval if one is needed, and the simulation. A failed read, a refused or failed
 * approval transaction and a changed session still reject with their own error. */
export async function prepareSubmission(
  ctx: QuoteContext,
  {
    q,
    signer,
    progress,
    current,
    observe,
  }: {
    q: IndexQuote;
    signer: Signer;
    progress: (message: string) => void;
    current: (scope?: string) => Result<void, { code: "WALLET_CHANGED"; message: string }>;
    observe: (p: QuickBuyProgress) => void;
  },
): Promise<Submittable<ReadyCall>> {
  const checked = await ctx.client.checkQuote(q, signer);
  if (checked.kind === "error") return checked;
  const reviewed = checked.value;
  const verified = verifyCall(ctx, q);
  if (verified.kind === "error") return verified;
  const economics = await checkEconomics(ctx, q, reviewed);
  if (economics.kind === "error") return economics;
  const strategy = ctx.client.manifest.executionVersion === 6 ? strategyReview(q) : undefined;
  if (strategy?.kind === "error") return strategy;
  const base = {
    account: q.binding.account,
    expiresAt: Number(q.binding.deadline),
    review: q.fingerprint,
    ...(strategy && { strategy: strategy.value }),
  };
  let minimumBlock = q.binding.block.number;
  if (q.spender) {
    const token = new Contract(ctx.client.manifest.settlementToken, INDEX_ERC20_ABI, signer);
    const covered = await checkFunding(ctx, q, signer, reviewed);
    if (covered.kind === "error") return covered;
    if (!covered.value) {
      const prompting = current();
      if (prompting.kind === "error") return prompting;
      progress("Approve the USDC limit in your wallet.");
      observe({ kind: "approval", stage: "approving" });
      const call = {
        to: ctx.client.manifest.settlementToken,
        value: 0n,
        data: token.interface.encodeFunctionData("approve", [q.spender, q.maxUsdc]),
      };
      if (!(await token.approve.staticCall(q.spender, q.maxUsdc, { from: base.account })))
        return refuseReview("APPROVAL_REFUSED", "USDC approval simulation failed.");
      const approval = await trackedTransaction({
        reader: ctx.client,
        intent: { ...base, block: reviewed, step: "approval", call },
        signer,
        progress: (p) => {
          observe({ ...p, kind: "approval" });
          if (p.message || p.hash) progress(p.message ?? "Confirming USDC approval " + p.hash);
        },
        checkCurrent: current,
        gasLimit: undefined,
        beforeSign: async () => {
          const again = await checkAgain(ctx, q, signer, reviewed);
          // An allowance that appeared since the review means this approval is no longer the reviewed step.
          await acceptedInput(
            again.kind === "ok" && again.value
              ? refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.")
              : again,
          );
        },
      });
      const receipt = await trackedValue(approval);
      const approved = current();
      if (approved.kind === "error") return approved;
      minimumBlock = receipt.blockNumber;
      const block = await ctx.client.block();
      if (block.number < minimumBlock || (await ctx.client.provider.getBlock(minimumBlock))?.hash !== receipt.blockHash)
        return refuseReview(
          "APPROVAL_UNCONFIRMED",
          "Waiting for a canonical approval block. Refresh the review shortly.",
        );
      const allowance = await new Contract(call.to, INDEX_ERC20_ABI, ctx.client.provider).allowance(
        base.account,
        q.spender,
        { blockTag: block.number },
      );
      if (allowance < q.maxUsdc) return refuseAllowance();
      await ctx.client.unchanged(block);
      observe({ kind: "approval", stage: "success", hash: receipt.hash, transactionStatus: "confirmed" });
    }
  }
  const session = current();
  if (session.kind === "error") return session;
  const rechecked = await ctx.client.checkQuote(q, signer);
  if (rechecked.kind === "error") return rechecked;
  const funded = rechecked.value;
  progress("Checking your transaction…");
  if (funded.number < minimumBlock) return refuseReview("BEHIND_APPROVAL", "The RPC is behind the confirmed approval.");
  if (funded.hash !== reviewed.hash) {
    const covered = await checkFunding(ctx, q, signer, funded);
    if (covered.kind === "error") return covered;
    if (!covered.value) return refuseAllowance();
    const repriced = await checkEconomics(ctx, q, funded);
    if (repriced.kind === "error") return repriced;
  }
  return simulateSubmission(ctx, { q, signer, funded, progress, current, observe });
}

export async function simulateSubmission(
  ctx: QuoteContext,
  {
    q,
    signer,
    funded,
    progress,
    current,
    observe,
  }: {
    q: IndexQuote;
    signer: Signer;
    funded: BlockRef;
    progress: (message: string) => void;
    current: () => Result<void, { code: "WALLET_CHANGED"; message: string }>;
    observe: (p: QuickBuyProgress) => void;
  },
): Promise<Submittable<ReadyCall>> {
  const strategy = ctx.client.manifest.executionVersion === 6;
  const tx = { from: q.binding.account, to: q.to, data: q.data, value: 0n };
  if (q.kind === "redeemInKind") {
    const amounts = await new Contract(q.to, INDEX_VAULT_ABI, ctx.client.provider).previewRedeem(q.shares, {
      blockTag: funded.number,
    });
    if (q.rows.length !== amounts.length || q.rows.some((row, i) => row.amount > amounts[i]))
      return refuseReview("AMOUNTS_CHANGED", "Redemption amounts changed. Review the basket again.");
  }
  const simulation = await ctx.callAt(tx, funded);
  if (
    q.kind === "create" &&
    (!q.predictedVault ||
      !sameAddress(ctx.creationInterface.decodeFunctionResult("createPortfolio", simulation)[0], q.predictedVault))
  )
    return refuseReview("VAULT_CHANGED", "Index creation simulation returned a different vault.");
  if (
    strategy &&
    q.kind !== "create" &&
    vaultInterface.decodeFunctionResult(q.kind === "deposit" ? "depositQuote" : "redeemQuote", simulation)[0] !==
      q.estimatedUsdc
  )
    return refuseReview(
      "AMOUNTS_CHANGED",
      "The simulated trade differs from the reviewed amount. Prepare the quote again.",
    );
  await ctx.client.unchanged(funded);
  const gas = await ctx.client.provider.estimateGas(tx);
  const session = current();
  if (session.kind === "error") return session;
  progress(
    q.kind === "create"
      ? "Confirm portfolio creation in your wallet."
      : "Confirm the portfolio transaction in your wallet.",
  );
  observe({ kind: "swap", stage: "writing" });
  const beforeSign = async (): Promise<Submittable> => {
    const covered = await checkAgain(ctx, q, signer, funded);
    if (covered.kind === "error") return covered;
    return covered.value ? ok(undefined) : refuseAllowance();
  };
  return ok({ block: funded, gasLimit: (gas * 120n) / 100n, beforeSign });
}
