import { err, type Result } from "@fusion/catalog-contracts";
import type { Entry, ScopeFailure } from "./journal";
import { receiptError, type ReceiptFailure } from "./receiptFailure";

/** The saved launch that a later status check must match exactly. */
type LaunchOperation = Pick<Entry, "id" | "scope" | "account" | "launch" | "dataHash">;

/** Why a wallet step stopped. The message is the text the visitor sees.
 * A failed read and a refusal in the wallet are not among these: they still reject with their own error. */
export interface StepFailure {
  code:
    | ReceiptFailure["code"]
    | ScopeFailure["code"]
    | "BUSY"
    | "WALLET_CHANGED"
    | "DEPLOYMENT_CHANGED"
    | "REVIEW_OUTDATED"
    | "REVIEW_INCOMPLETE"
    | "RECORD_MISMATCH"
    | "RECORD_CHANGED"
    | "RECORD_UNAVAILABLE"
    | "INVALID_HASH"
    | "RECEIPT_PENDING"
    | "RECEIPT_UNREADABLE"
    | "UNRESOLVED"
    | "OUTCOME_UNKNOWN"
    | "UNCONFIRMED"
    | "NOT_EXECUTED";
  message: string;
  /** Set while a launch may still be mined, so that the view that started it can check this operation again. */
  launch?: LaunchOperation;
}
export type Tracked<T> = Result<T, StepFailure>;

/** `operation` is the saved step that may still be mined. Only a launch is offered for another check. */
export function refuse(code: StepFailure["code"], message: string, operation?: Entry): Tracked<never> {
  return err({ code, message, ...(operation?.step === "create" && { launch: operation }) });
}

/** Only the view that initiated this launch gets a read-only retry for its exact operation. */
export class PendingLaunch extends Error {
  constructor(
    message: string,
    readonly operation: LaunchOperation,
  ) {
    super(message);
  }
}

/** Translate a tracked outcome to the wallet client’s promise contract. The refusal stops it here, before its next step. */
export async function trackedValue<T>(tracked: Tracked<T>): Promise<T> {
  if (tracked.kind === "ok") return tracked.value;
  const { code, message, launch } = tracked.error;
  return Promise.reject(launch ? new PendingLaunch(message, launch) : receiptError({ code, message }));
}
