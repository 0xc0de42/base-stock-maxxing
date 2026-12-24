import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { err, ok, type Result } from "@fusion/catalog-contracts";

/** stopped: the caller asked for it. failed: everything else. A runner reports its own details on stderr. */
export type StepFailure = "failed" | "stopped";
export interface StepControl {
  signal: AbortSignal;
  /** See `RunLock.keeper`. */
  keeper?: Writable | undefined;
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
    child.once("exit", code => finish(code === 0 ? ok(undefined) : err(signal.aborted ? "stopped" : "failed")));
  });
}
