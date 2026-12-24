import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { linkSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Writable } from "node:stream";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

/**
 * A writer's lock file, plus the proof that its owner is alive.
 *
 * Every run is a new container on a shared volume, so a process number says nothing about the owner.
 * A helper process therefore holds a kernel lock (flock) on the lock file's directory for as long as
 * its input stays open. The kernel closes that input when the owner dies, however it dies, and all
 * containers on the host see the same kernel lock. A lock file without the kernel lock means that its
 * owner is gone.
 */
const marker = z.strictObject({
  version: z.literal(1),
  /** `none`: the owner ran where flock is missing, so nothing can prove that it is gone. */
  guard: z.enum(["kernel", "none"]),
  pid: z.int().positive(),
  startedAt: z.iso.datetime(),
});

/** ACTIVE: a live owner holds the lock. UNPROVEN: a lock file exists and nothing proves its owner is gone. */
export type RunLockError = "ACTIVE" | "UNPROVEN";

export interface RunLock {
  /** Aborted by SIGINT, SIGTERM or the loss of the kernel lock. Finish the current block, then release. */
  signal: AbortSignal;
  /** For a child that writes on the owner's behalf: the lock then outlives an owner killed before its child. */
  keeper: Writable | undefined;
  release(): Promise<void>;
}

/** Turns SIGINT and SIGTERM into an abort instead of an immediate exit. */
export function stopOnSignal() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return { signal: controller.signal, stop, dispose() {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  } };
}

type Guard =
  | { kind: "held"; keeper: Writable; release(): Promise<void> }
  | { kind: "busy" }
  | { kind: "unsupported" };

const BUSY_EXIT = 75;
/** Long enough for the helper of an owner that has just exited to notice. */
const WAIT_SECONDS = 1;

async function guardDirectory(directory: string, lost: () => void): Promise<Guard> {
  // Its own session keeps the helper out of reach of a terminal's Ctrl+C.
  const helper = spawn("flock", ["--timeout", String(WAIT_SECONDS), "--conflict-exit-code", String(BUSY_EXIT), directory,
    "sh", "-c", "echo held && exec cat > /dev/null"], { stdio: ["pipe", "pipe", "ignore"], detached: true });
  helper.stdin.on("error", () => { /* The exit event reports a lost helper. */ });
  const start = await new Promise<Guard["kind"]>(resolve => {
    helper.stdout.once("data", () => resolve("held"));
    helper.once("error", () => resolve("unsupported"));
    helper.once("exit", code => resolve(code === BUSY_EXIT ? "busy" : "unsupported"));
  });
  if (start !== "held") return { kind: start };
  let released = false;
  const exited = once(helper, "exit").then(() => { if (!released) lost(); });
  return { kind: "held", keeper: helper.stdin, async release() {
    released = true;
    helper.stdin.end();
    await exited;
  } };
}

function provenByKernel(file: string): boolean {
  try { return marker.safeParse(JSON.parse(readFileSync(file, "utf8"))).data?.guard === "kernel"; }
  catch { return false; }
}

const alreadyExists = (error: unknown) => error instanceof Error && "code" in error && error.code === "EEXIST";

/** Claim `file` for this process. Its directory must exist. */
export async function holdRunLock(file: string): Promise<Result<RunLock, RunLockError>> {
  // Installed before the lock file exists, so a signal never ends the process with the file left behind.
  const stop = stopOnSignal();
  const guard = await guardDirectory(dirname(file), stop.stop);
  const abandon = async () => {
    if (guard.kind === "held") await guard.release();
    stop.dispose();
  };
  if (guard.kind === "busy") {
    await abandon();
    return err("ACTIVE");
  }
  const content: z.infer<typeof marker> = { version: 1, guard: guard.kind === "held" ? "kernel" : "none",
    pid: process.pid, startedAt: new Date().toISOString() };
  // A finished draft is moved into place, so a lock file is never seen half written.
  const draft = file + "." + randomUUID();
  try {
    writeFileSync(draft, JSON.stringify(content), { flag: "wx", flush: true });
    try {
      linkSync(draft, file);
    } catch (error) {
      if (!alreadyExists(error)) throw error;
      if (guard.kind !== "held" || !provenByKernel(file)) {
        await abandon();
        return err("UNPROVEN");
      }
      renameSync(draft, file);
      console.warn("Recovered " + file + ". Its owner was stopped by force.");
    }
  } catch (error) {
    await abandon();
    throw error;
  } finally {
    rmSync(draft, { force: true });
  }
  return ok({ signal: stop.signal, keeper: guard.kind === "held" ? guard.keeper : undefined, async release() {
    try { unlinkSync(file); }
    finally { await abandon(); }
  } });
}

export function describeRunLockError(file: string, error: RunLockError): string {
  switch (error) {
    case "ACTIVE": return "Population runner is already active: " + file + ".";
    case "UNPROVEN": return "Population runner is already active or its lock survived a forced stop: " + file +
      ". Nothing proves that its owner is gone. Stop the runner before recovering its lock; see docs/architecture/FORK-RUNTIME.md.";
  }
}
