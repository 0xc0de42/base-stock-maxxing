import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { BLOCK_UNAVAILABLE_EXIT, FORK_MISMATCH_EXIT, INTERRUPTED_EXIT } from "./interruption";

/**
 * stopped: the caller asked for it. interrupted: a new attempt can continue from the runner's journal.
 * failed: a new attempt would fail again. A runner reports its own details on stderr.
 */
export type StepFailure = "failed" | "interrupted" | "stopped" | "APP_BLOCK_UNAVAILABLE" | "APP_FORK_MISMATCH";
export interface StepControl {
  signal: AbortSignal;
  /** See `RunLock.keeper`. */
  keeper?: Writable | undefined;
}

function stepFailure(code: number | null, signal: NodeJS.Signals | null): StepFailure {
  if (code === BLOCK_UNAVAILABLE_EXIT) return "APP_BLOCK_UNAVAILABLE";
  if (code === FORK_MISMATCH_EXIT) return "APP_FORK_MISMATCH";
  if (code !== null) return code === INTERRUPTED_EXIT ? "interrupted" : "failed";
  // Killed by the system, for example for its memory use. SIGTERM and SIGINT are somebody's decision.
  return signal === "SIGTERM" || signal === "SIGINT" ? "failed" : "interrupted";
}

/** Run one Node child to its end. An abort asks it to stop with SIGTERM, and still waits for it. */
export function runStep(file: string, args: string[], { signal, keeper }: StepControl): Promise<Result<void, StepFailure>> {
  if (signal.aborted) return Promise.resolve(err("stopped"));
  return new Promise(resolve => {
    const child = spawn(process.execPath, [file, ...args],
      { stdio: ["inherit", "inherit", "inherit", ...(keeper ? [keeper] : [])] });
    const stop = () => { child.kill("SIGTERM"); };
    signal.addEventListener("abort", stop, { once: true });
    const finish = (result: Result<void, StepFailure>) => {
      signal.removeEventListener("abort", stop);
      resolve(result);
    };
    child.once("error", () => finish(err("failed")));
    child.once("exit", (code, killedBy) =>
      finish(code === 0 ? ok(undefined) : err(signal.aborted ? "stopped" : stepFailure(code, killedBy))));
  });
}
