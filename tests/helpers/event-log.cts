import assert from "node:assert/strict";
import type { EventLog, Log } from "ethers";
/** A query may also return raw logs; assertions require a successfully decoded event. */
export function decodedEvent(log: Log | EventLog): EventLog {
  assert("args" in log, "Expected an ABI-decoded event log");
  return log;
}
