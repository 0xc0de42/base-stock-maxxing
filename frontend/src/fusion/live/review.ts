import { Interface } from "ethers";
import { EXECUTOR_ABI, FACTORY_ABI, VAULT_ABI } from "./abi";
import { usdtInterface } from "./usdt";
import { encodeExecutionRoute } from "./executionRoutes";
import { hashValue, sameAddress } from "./units";
import type { Address, PreparedAction, ReadinessIssue, UnsignedCall } from "./types";

export interface ApprovalStep {
  kind: "reset" | "approve";
  token: Address;
  spender: Address;
  amount: bigint;
}
export type ActionReview =
  | { kind: "blocked"; issues: ReadinessIssue[] }
  | { kind: "approvalRequired"; steps: ApprovalStep[] }
  | { kind: "readyToSubmit"; transaction: UnsignedCall };

const vault = new Interface(VAULT_ABI);
const factory = new Interface(FACTORY_ABI);
const executor = new Interface(EXECUTOR_ABI);
const methods = {
  claimRevenue: "claimRevenue",
  forwardRevenue: "forwardTaxRevenue",
  forwardNativeRevenue: "forwardNativeTaxRevenue",
  accumulate: "executeAccumulation",
  retire: "executeRetirement",
  depositQuote: "depositQuote",
  redeemQuote: "redeemQuote",
  depositInKind: "depositInKind",
  redeemInKind: "redeemInKind",
};

/** The backend retains the full, locally generated commitment. Never expose a provisional call as executable. */
export function reviewAction(plan: PreparedAction): ActionReview {
  const { id, ...body } = plan;
  const blocked = (message: string): ActionReview => ({
    kind: "blocked",
    issues: [{ code: "REVIEW_REQUIRED", message }],
  });
  if (hashValue(body) !== id) return blocked("The prepared review changed.");
  if (plan.blockers.length || plan.simulation === "blocked") return { kind: "blocked", issues: plan.blockers };
  const steps: ApprovalStep[] = [];
  for (const { token, spender, amount, allowance, balance } of plan.approvals) {
    if (balance < amount || amount <= 0n) return blocked("Invalid funding limit.");
    if (allowance >= amount) continue;
    if (allowance > 0n) steps.push({ kind: "reset", token: token.address, spender, amount: 0n });
    steps.push({ kind: "approve", token: token.address, spender, amount });
  }
  if (steps.length && plan.simulation === "needs-approval") return { kind: "approvalRequired", steps };
  if (steps.length || plan.simulation !== "passed" || plan.quoteOnly)
    return blocked("A funded simulation is required.");
  const { data, to, value } = plan.transaction;
  let valid = false;
  try {
    const request = plan.request;
    if (plan.kind === "create") {
      const method = plan.draft?.basket.executionRoutes
        ? "createVaultWithRoutes"
        : plan.draft?.mode === "inKind"
          ? "createVaultInKind"
          : "createVaultWithQuote";
      const { nativePlan, draft } = plan;
      if (draft && nativePlan) {
        const { assets, amounts, executionRoutes } = draft.basket;
        const basket = executionRoutes
          ? { assets, amounts, routes: executionRoutes.map(encodeExecutionRoute) }
          : draft.basket;
        const args: unknown[] = [basket, nativePlan.launchConfig, draft.revenue];
        if (draft.mode === "withQuote") args.push(draft.maxQuote);
        valid =
          plan.binding.requestHash === hashValue(draft) &&
          sameAddress(to, plan.binding.factory) &&
          sameAddress(nativePlan.creator, plan.binding.account) &&
          value === nativePlan.nativeValue &&
          nativePlan.launchConfig.seedShares === draft.seedShares &&
          nativePlan.launchConfig.minCreatorShares === draft.minCreatorShares &&
          factory.encodeFunctionData(method, args) === data;
      }
    } else if (
      request &&
      request.kind === plan.kind &&
      plan.binding.requestHash === hashValue(request) &&
      value === 0n
    ) {
      const deadline = BigInt(plan.binding.expiresAt);
      switch (request.kind) {
        case "poolBuy":
        case "poolSell": {
          const call = executor.parseTransaction({ data });
          valid =
            call?.name === "exactInput" &&
            sameAddress(call.args[5], plan.binding.account) &&
            call.args[3] === request.amountIn &&
            call.args[4] === request.minOut &&
            call.args[6] === deadline;
          break;
        }
        case "depositUsdt":
        case "redeemUsdt": {
          const args =
            request.kind === "depositUsdt"
              ? [request.vault, request.shares, request.quoteBudget, request.maxUsdt, deadline]
              : [request.vault, request.shares, request.minUsdt, deadline];
          valid = usdtInterface.encodeFunctionData(request.kind, args) === data;
          break;
        }
        case "claimRewards":
          // The venue adapter re-derives the tracker, receiver and epoch in LiveBackend.fresh.
          valid = true;
          break;
        default: {
          let args: unknown[] = [];
          switch (request.kind) {
            case "depositQuote":
              args = [request.shares, request.maxQuote, deadline];
              break;
            case "redeemQuote":
              args = [request.shares, request.minQuote, deadline];
              break;
            case "depositInKind":
              args = [request.shares, request.caps, request.maxStrategyQuote, deadline];
              break;
            case "redeemInKind":
              args = [request.shares, request.minima, request.minQuote, deadline];
              break;
            case "accumulate":
              args = [request.scaleWad];
              break;
            case "retire":
              args = [request.budget];
              break;
          }
          valid = sameAddress(to, request.vault) && vault.encodeFunctionData(methods[request.kind], args) === data;
        }
      }
    }
  } catch {
    return blocked("Invalid calldata for this operation.");
  }
  return valid
    ? { kind: "readyToSubmit", transaction: { ...plan.transaction } }
    : blocked("The call differs from the review.");
}
