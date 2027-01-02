import { temporaryRead } from "../curated/read";
import type { AppBlockError } from "../seed/app-block";

/** A runner exits with this status when a new attempt can continue from its journal (EX_TEMPFAIL). */
export const INTERRUPTED_EXIT = 75;
export const BLOCK_UNAVAILABLE_EXIT = 76;
export const FORK_MISMATCH_EXIT = 77;

const connectionCodes = new Set(["SERVER_ERROR", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "APP_CONFIG_UNREACHABLE"]);

/** Another writer's block or transaction came between a review and its block. These errors carry no code. */
const movedHead = new Set([
  "Batch quote changed",
  "Chain snapshot changed. Refresh the quote.",
  // The runner's own transactions may be mined. The next attempt reads their receipts from the journal first.
  "Unexpected batch block. Reconcile the journal before resuming.",
]);

/**
 * Whether a new attempt can succeed where this one stopped: the connection failed, or the head moved.
 * Everything else is final. That includes a changed fork, a receipt that contradicts the journal and an
 * unresolved transaction, which the runners report as failed assertions or plain errors.
 */
export function isInterruption(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    // Node can append a comparison to an assertion's own message.
    if (temporaryRead(current) || current.name === "TimeoutError" || movedHead.has(current.message.split("\n")[0])) return true;
    if ("code" in current && current.code === "APP_CONFIG_INDEX_PENDING") return true;
    if ("code" in current && typeof current.code === "string" && connectionCodes.has(current.code)) return true;
    if ("simulationCode" in current && current.simulationCode === "STALE_HASH") return true;
    current = current.cause;
  }
  return false;
}

export const failureExit = (error: unknown) => isInterruption(error) ? INTERRUPTED_EXIT : 1;

export function reportBlockFailure(error: AppBlockError): number {
  const unavailable = error.code === "APP_BLOCK_UNAVAILABLE";
  console.error(JSON.stringify({ check: "demo-block", ...error, recovery: unavailable ? "verify-journal" : "stop-and-verify-fork" }));
  return unavailable ? BLOCK_UNAVAILABLE_EXIT : FORK_MISMATCH_EXIT;
}
