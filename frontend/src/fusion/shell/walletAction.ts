import { logger } from "../../config/logger";

type WalletAction = "connect" | "switch-network" | "select-account" | "request-accounts" | "add-local-network";

/**
 * Starts a wallet action from a button, where nobody waits for it. The host or the action itself tells the visitor
 * about an expected failure, such as a refused request, so only a defect arrives here.
 */
export function startWalletAction(action: WalletAction, run: () => Promise<void>): void {
  run().catch((error: unknown) => logger.error("wallet.action.defect", { action, error }));
}
