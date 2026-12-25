import { err, type Result } from "@fusion/catalog-contracts";
import type { Address } from "./types";
import { errorMessage } from "./units";

/** Why the wallet can't be used for what was asked. The message is the text the visitor sees. */
export interface WalletFailure {
  code:
    | "NO_WALLET"
    | "NOT_CONNECTED"
    | "ACCOUNT_UNAVAILABLE"
    | "ACCOUNT_CHANGED"
    | "WALLET_CHANGED"
    | "WRONG_NETWORK"
    | "NOT_LOCAL"
    | "NETWORK_UNKNOWN"
    | "UNSUPPORTED"
    | "REQUEST_FAILED";
  message: string;
  /** What the wallet threw or rejected with, for `REQUEST_FAILED`. */
  cause?: unknown;
}
export type WalletAnswer<T> = Result<T, WalletFailure>;

/** The account a transaction is prepared for, and whether the wallet still has it on the same network. */
export interface WalletSession {
  account: Address;
  isCurrent(): boolean;
}

export function refuseWallet(code: Exclude<WalletFailure["code"], "REQUEST_FAILED">, message: string) {
  return err<WalletFailure>({ code, message });
}

export function requestFailed(cause: unknown) {
  return err<WalletFailure>({ code: "REQUEST_FAILED", message: errorMessage(cause), cause });
}
