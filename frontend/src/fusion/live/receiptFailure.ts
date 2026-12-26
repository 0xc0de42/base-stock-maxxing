import type { Result } from "@fusion/catalog-contracts";

/** Why a mined transaction does not count as the reviewed one. The message is the text the visitor sees.
 * A failed RPC read is not one of these: it still rejects, so that the caller can retry the read. */
export interface ReceiptFailure {
  code:
    | "WAITING_FOR_EVIDENCE"
    | "BLOCK_CHANGED"
    | "CALL_MISMATCH"
    | "REVIEW_MISMATCH"
    | "EVENT_MISSING"
    | "DELIVERY_MISMATCH"
    | "REGISTRATION_MISMATCH"
    | "ALLOCATOR_MISMATCH"
    | "INCOMPLETE_RECEIPT";
  message: string;
}
export type Checked<T> = Result<T, ReceiptFailure>;

/** For a caller that still reports by throwing. Only an incomplete receipt carries its code, because the
 * demo's journals record the code of an error that has one. */
export function receiptError({ code, message }: { code: string; message: string }): Error {
  const error = new Error(message);
  return code === "INCOMPLETE_RECEIPT" ? Object.assign(error, { code }) : error;
}
