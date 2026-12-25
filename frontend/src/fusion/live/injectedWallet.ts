/** The wallet extension is code we don't control: every call to it can throw. Here such a call is logged instead. */
import { getAddress, type Eip1193Provider } from "ethers";
import { logger } from "../../config/logger";
import type { Address } from "./types";

type WalletListener = (...args: unknown[]) => void;
export type InjectedProvider = Eip1193Provider & {
  on?: (name: string, handler: WalletListener) => void;
  removeListener?: (name: string, handler: WalletListener) => void;
};
type WalletEvents = Record<"accountsChanged" | "chainChanged" | "disconnect", WalletListener>;

/**
 * Listens to the wallet and returns how to stop. A wallet that refuses a listener stays usable: `signer` asks it for
 * the account and the network again before anything is signed.
 */
export function watchWallet(ethereum: InjectedProvider, events: WalletEvents): () => void {
  const forEachEvent = (action: "on" | "removeListener") => {
    for (const [name, handler] of Object.entries(events)) {
      try {
        ethereum[action]?.(name, handler);
      } catch (error) {
        logger.warn("wallet.listener.failed", { action, name, error });
      }
    }
  };
  forEachEvent("on");
  return () => forEachEvent("removeListener");
}

/**
 * Asks the wallet something at page start. Without a usable answer `onAnswer` has no effect, and the value stays
 * unknown.
 */
export function readWallet(
  ethereum: InjectedProvider,
  method: "eth_accounts" | "eth_chainId",
  onAnswer: (value: unknown) => void,
): void {
  const read = async () => onAnswer(await ethereum.request({ method }));
  read().catch((error: unknown) => logger.warn("wallet.read.failed", { method, error }));
}

/**
 * The accounts in an `accountsChanged` event. A list with something else than addresses counts as no account: the
 * wallet did change, so the previous account must not stay in use.
 */
export function announcedAccounts(value: unknown): Address[] {
  if (!Array.isArray(value)) return [];
  try {
    return value.map((account) => getAddress(account) as Address);
  } catch (error) {
    logger.warn("wallet.accounts.invalid", { error });
    return [];
  }
}
