import type { TransactionReceipt, TransactionResponse } from "ethers";
import type { Progress } from "./types";

/** A mined nonce replacement is terminal for the original activity entry.
 * Only ethers' same-call repricing classification can complete our operation. */
export async function confirmedTransaction(
  tx: Pick<TransactionResponse, "hash" | "wait">,
  onProgress?: (progress: Progress) => void,
): Promise<TransactionReceipt> {
  try {
    const receipt = await tx.wait(1);
    if (!receipt || (receipt.status !== 0 && receipt.status !== 1))
      throw new Error("Transaction receipt is unavailable; check its status before retrying");
    if (receipt.status === 0) {
      onProgress?.({
        stage: "failed",
        hash: receipt.hash,
        transactionStatus: "reverted",
        message: "Transaction reverted onchain.",
      });
      throw new Error("Transaction failed onchain");
    }
    return receipt;
  } catch (error) {
    const replacement = error as {
      code?: string;
      cancelled?: boolean;
      reason?: string;
      receipt?: TransactionReceipt;
    };
    if (replacement.code === "TRANSACTION_REPLACED" && replacement.receipt) {
      const receipt = replacement.receipt;
      const sameCall = !replacement.cancelled && replacement.reason === "repriced";
      if (sameCall) {
        if (receipt.status !== 0 && receipt.status !== 1) {
          onProgress?.({ stage: "confirming", hash: receipt.hash, replacedHash: tx.hash });
          throw new Error("Replacement receipt status is unavailable; check its status before retrying");
        }
        onProgress?.({
          stage: "replaced",
          hash: receipt.hash,
          replacedHash: tx.hash,
          transactionStatus: receipt.status === 1 ? "confirmed" : "reverted",
          message:
            receipt.status === 1
              ? "Wallet fee replacement confirmed the reviewed transaction."
              : "Wallet fee replacement reverted onchain.",
        });
        if (receipt.status === 1) return receipt;
        throw new Error("Replacement transaction reverted onchain");
      }
      const cancelled = replacement.reason === "cancelled";
      onProgress?.({
        stage: cancelled ? "cancelled" : "replaced",
        hash: receipt.hash,
        replacedHash: tx.hash,
        transactionStatus: cancelled ? "cancelled" : "replaced",
        message: cancelled
          ? "The wallet cancelled this transaction."
          : "The wallet replaced this transaction with a different call; the reviewed action was not confirmed.",
      });
      throw new Error(
        cancelled
          ? "Transaction cancelled in the wallet"
          : "Transaction replaced with a different call; inspect the replacement before retrying",
      );
    }
    if (replacement.receipt?.status === 0) {
      onProgress?.({
        stage: "failed",
        hash: replacement.receipt.hash || tx.hash,
        transactionStatus: "reverted",
        message: "Transaction reverted onchain.",
      });
    }
    throw error;
  }
}
