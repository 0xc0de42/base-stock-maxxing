import { ok, err, type Result } from "@fusion/catalog-contracts";
import { strategyFeesComplete } from "./vaultFees";
import { Interface, type Signer, type TransactionReceipt } from "ethers";
import type { Address } from "../live/types";
import type { QuickBuyProgress } from "../live/types";
import { parseTokenAmount, sameAddress } from "../live/units";
import type { WalletAnswer, WalletFailure } from "../live/walletFailure";
import { INDEX_VAULT_ABI } from "./abi";
import type { IndexClient } from "./client";
import type { IndexQuote } from "./types";

const vault = new Interface(INDEX_VAULT_ABI);

/** Verify the emitting vault, recipient, exact signed issuance and actual capped spend. */
export function indexDepositFill(q: IndexQuote, receipt: TransactionReceipt) {
  const topic = vault.getEvent("Deposited")?.topicHash;
  const events = receipt.logs.filter((l) => sameAddress(l.address, q.to) && l.topics[0] === topic);
  const event = events.length === 1 ? vault.parseLog(events[0]) : undefined;
  const call = vault.decodeFunctionData("depositQuote", q.data);
  if (
    q.kind !== "deposit" ||
    receipt.status !== 1 ||
    !receipt.to ||
    !sameAddress(receipt.to, q.to) ||
    !sameAddress(receipt.from, q.binding.account) ||
    call.shares !== q.shares ||
    call.maxQuote !== q.maxUsdc ||
    !event ||
    !sameAddress(event.args.holder, q.binding.account) ||
    event.args.shares !== q.shares ||
    event.args.spentQuote <= 0n ||
    event.args.spentQuote > q.maxUsdc ||
    event.args.amounts.length !== q.rows.length ||
    q.rows.some((r, i) => event.args.amounts[i] < r.amount)
  ) {
    throw new Error("Deposit mined, but the receipt does not verify the signed shares and backing purchase.");
  }
  // Other proportional deposits/redemptions can increase per-share backing through rounding.
  // The immutable vault enforces the live ratio; the signed share count and spend cap stay exact.
  const spent: bigint = event.args.spentQuote;
  return {
    hash: receipt.hash,
    blockNumber: receipt.blockNumber,
    received: q.shares,
    decimals: 18,
    spent,
    refund: q.maxUsdc - spent,
    issuance: true,
  };
}

/** Why nothing was signed: the terms or the review stopped the buy, or the wallet did. */
type DepositRefusal = "CANCELLED" | "INVALID_TERMS" | "REVIEW_REQUIRED" | WalletFailure;
type DepositResult = Result<ReturnType<typeof indexDepositFill>, DepositRefusal>;

export async function runIndexQuickBuy(
  client: IndexClient,
  input: { account: Address; token: Address; amount: string; slippage: string },
  signer: () => Promise<WalletAnswer<Signer>>,
  report: (p: QuickBuyProgress) => void,
  isCurrent: (scope?: string) => boolean,
  review?: (quote: IndexQuote) => Promise<"confirm" | "cancel">,
): Promise<DepositResult> {
  const version = client.manifest.executionVersion;
  if (version !== 2 && (!review || (version !== 5 && version !== 6))) return err("REVIEW_REQUIRED");
  const current = () => {
    if (!isCurrent()) throw new Error("Wallet account or network changed. Select Buy again.");
  };
  current();
  report({ kind: "swap", stage: "validating", message: "Quoting proportional backing and newly issued shares…" });
  const q = await client.prepareDeposit(input.account, input.token, input.amount, input.slippage);
  current();
  const amount = parseTokenAmount(input.amount, 6);
  if (
    q.kind !== "deposit" ||
    !sameAddress(q.to, input.token) ||
    !sameAddress(q.binding.account, input.account) ||
    amount.kind === "error" ||
    q.maxUsdc !== amount.value
  )
    return err("INVALID_TERMS");
  if (version !== 2) {
    if (
      !review ||
      !q.fees ||
      q.fees.gross !== q.estimatedUsdc ||
      q.estimatedUsdc > q.maxUsdc ||
      !sameAddress(q.binding.factory, client.manifest.contracts.factory) ||
      q.binding.chainId !== client.manifest.chainId ||
      (version === 6 &&
        (!strategyFeesComplete(q.fees) || (q.rows.some((row) => row.route.kind === "index") && !q.nestedFees)))
    ) {
      return err("INVALID_TERMS");
    }
    if ((await review(q)) !== "confirm") return err("CANCELLED");
    current();
  }
  const details = { minOut: q.shares, expectedOut: q.shares, decimals: 18, route: "Proportional vault issuance" };
  const wallet = await signer();
  if (wallet.kind === "error") return wallet;
  const receipt = await client.execute(
    q,
    wallet.value,
    (message) => report({ ...details, kind: "swap", stage: "validating", message }),
    isCurrent,
    (p) => report({ ...details, ...p }),
  );
  try {
    const result = indexDepositFill(q, receipt);
    report({
      ...details,
      kind: "swap",
      stage: "success",
      hash: result.hash,
      received: result.received,
      transactionStatus: "confirmed",
    });
    return ok(result);
  } catch (error) {
    report({ ...details, kind: "swap", stage: "failed", hash: receipt.hash });
    throw error;
  }
}
