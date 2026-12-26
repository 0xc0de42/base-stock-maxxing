import { ok, err, type Result } from "@fusion/catalog-contracts";
import { strategyFeesComplete } from "./vaultFees";
import { Interface, type Signer, type TransactionReceipt } from "ethers";
import type { Address } from "../live/types";
import type { QuickBuyProgress } from "../live/types";
import type { ReceiptFailure } from "../live/receiptFailure";
import { errorMessage, parseTokenAmount, sameAddress } from "../live/units";
import { refuseWallet, type WalletAnswer, type WalletFailure } from "../live/walletFailure";
import { INDEX_VAULT_ABI } from "./abi";
import type { IndexClient } from "./client";
import type { IndexQuote } from "./types";

const vault = new Interface(INDEX_VAULT_ABI);

/** The deposit was mined, but nothing shows that the signed shares were delivered. */
type FillFailure = ReceiptFailure | { code: "UNREADABLE_RECEIPT"; message: string; cause: unknown };
interface DepositFill {
  hash: string;
  blockNumber: number;
  received: bigint;
  decimals: number;
  spent: bigint;
  refund: bigint;
  issuance: boolean;
}

/** The signed call and the vault's own deposit event, if there is exactly one. */
function readDeposit(q: IndexQuote, receipt: TransactionReceipt) {
  const topic = vault.getEvent("Deposited")?.topicHash;
  const events = receipt.logs.filter((l) => sameAddress(l.address, q.to) && l.topics[0] === topic);
  try {
    const event = events.length === 1 ? vault.parseLog(events[0]) : undefined;
    return ok({ event, call: vault.decodeFunctionData("depositQuote", q.data) });
  } catch (cause) {
    return err<FillFailure>({ code: "UNREADABLE_RECEIPT", message: errorMessage(cause), cause });
  }
}

/** Verify the emitting vault, recipient, exact signed issuance and actual capped spend. */
export function indexDepositFill(q: IndexQuote, receipt: TransactionReceipt): Result<DepositFill, FillFailure> {
  const deposit = readDeposit(q, receipt);
  if (deposit.kind === "error") return deposit;
  const { event, call } = deposit.value;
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
    return err({
      code: "DELIVERY_MISMATCH",
      message: "Deposit mined, but the receipt does not verify the signed shares and backing purchase.",
    });
  }
  // Other proportional deposits/redemptions can increase per-share backing through rounding.
  // The immutable vault enforces the live ratio; the signed share count and spend cap stay exact.
  const spent: bigint = event.args.spentQuote;
  return ok({
    hash: receipt.hash,
    blockNumber: receipt.blockNumber,
    received: q.shares,
    decimals: 18,
    spent,
    refund: q.maxUsdc - spent,
    issuance: true,
  });
}

/** Why nothing was signed: the terms or the review stopped the buy, or the wallet did. */
type DepositRefusal = "CANCELLED" | "INVALID_TERMS" | "REVIEW_REQUIRED" | WalletFailure;
/** Only a `FillFailure` comes after signing. Everything `client.execute` refuses still rejects. */
type DepositResult = Result<DepositFill, DepositRefusal | FillFailure>;

const walletChanged = () => refuseWallet("WALLET_CHANGED", "Wallet account or network changed. Select Buy again.");

export async function runIndexQuickBuy({
  client,
  input,
  signer,
  report,
  isCurrent,
  review,
}: {
  client: IndexClient;
  input: { account: Address; token: Address; amount: string; slippage: string };
  signer: () => Promise<WalletAnswer<Signer>>;
  report: (p: QuickBuyProgress) => void;
  isCurrent: (scope?: string) => boolean;
  review?: (quote: IndexQuote) => Promise<"confirm" | "cancel">;
}): Promise<DepositResult> {
  const version = client.manifest.executionVersion;
  if (version !== 2 && (!review || (version !== 5 && version !== 6))) return err("REVIEW_REQUIRED");
  if (!isCurrent()) return walletChanged();
  report({ kind: "swap", stage: "validating", message: "Quoting proportional backing and newly issued shares…" });
  const q = await client.prepareDeposit(input.account, input.token, input.amount, input.slippage);
  if (!isCurrent()) return walletChanged();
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
    if (!isCurrent()) return walletChanged();
  }
  const details = { minOut: q.shares, expectedOut: q.shares, decimals: 18, route: "Proportional vault issuance" };
  const wallet = await signer();
  if (wallet.kind === "error") return wallet;
  const receipt = await client.execute({
    q,
    signer: wallet.value,
    progress: (message) => report({ ...details, kind: "swap", stage: "validating", message }),
    isCurrent,
    observe: (p) => report({ ...details, ...p }),
  });
  const fill = indexDepositFill(q, receipt);
  if (fill.kind === "error") {
    report({ ...details, kind: "swap", stage: "failed", hash: receipt.hash });
    return fill;
  }
  report({
    ...details,
    kind: "swap",
    stage: "success",
    hash: fill.value.hash,
    received: fill.value.received,
    transactionStatus: "confirmed",
  });
  return fill;
}
