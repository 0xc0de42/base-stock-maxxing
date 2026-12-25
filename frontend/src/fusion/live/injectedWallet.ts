/** The wallet extension is code we don't control: every call to it can throw. Here such a call is logged or answered
 * with a `Result` instead. */
import { ok } from "@fusion/catalog-contracts";
import { getAddress, type Eip1193Provider } from "ethers";
import { logger } from "../../config/logger";
import type { Address } from "./types";
import { requestFailed, type WalletAnswer, type WalletFailure } from "./walletFailure";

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

/** Asks the wallet something for the visitor. A refusal, or a wallet that can't be asked, is a failure with its cause. */
export async function askWallet(
  ethereum: InjectedProvider,
  method: string,
  params?: unknown[],
): Promise<WalletAnswer<unknown>> {
  try {
    return ok(await ethereum.request({ method, ...(params && { params }) }));
  } catch (error) {
    return requestFailed(error);
  }
}

/** The error codes of EIP-1193, EIP-3085 and JSON-RPC that the app answers in its own way. */
export const WALLET_CODE = {
  rejectedByUser: 4001,
  unauthorized: 4100,
  unsupportedMethod: 4200,
  unknownChain: 4902,
  methodNotFound: -32601,
} as const;

export function hasWalletCode({ cause }: WalletFailure, ...codes: number[]): boolean {
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return typeof code === "number" && codes.includes(code);
}

/** The accounts in the wallet's answer, the active one first. One that is not an address makes the answer unusable. */
export function authorizedAccounts(value: unknown): WalletAnswer<Address[]> {
  if (!Array.isArray(value)) return ok([]);
  try {
    return ok(value.map((account) => getAddress(account) as Address));
  } catch (error) {
    return requestFailed(error);
  }
}

/** Whether the wallet's answer offers `account`. The accounts after it don't matter. */
export function offersAccount(value: unknown, account: Address): WalletAnswer<boolean> {
  try {
    return ok(Array.isArray(value) && value.some((offered) => getAddress(offered) === account));
  } catch (error) {
    return requestFailed(error);
  }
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
