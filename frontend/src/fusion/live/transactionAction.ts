import { logger } from "../../config/logger";

type TransactionAction = "launch" | "portfolio-quote" | "portfolio-trade" | "quick-buy";

/**
 * Starts a quote or a transaction from a button, where nobody waits for it. The action shows its expected failures and
 * releases its own lock, so only a defect arrives here. It is never repeated: the transaction may already be sent.
 */
export function startTransactionAction(action: TransactionAction, run: () => Promise<void>): void {
  run().catch((error: unknown) => logger.error("transaction.action.defect", { action, error }));
}
