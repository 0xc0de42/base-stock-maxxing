import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonRpcProvider } from "ethers";
import { z } from "zod";
import { hashSchema, none, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { ManifestReport } from "./summary";
import { batchEndpoint } from "./endpoints";
import {
  batchPaths, failureCode, recordComplete, recordOriginals, recordTopUp, reserveBatch, resumeBatch,
  type BatchJournal, type BatchOutcome, type BatchRun, type ChainPoint, type TopUpEvidence,
} from "./journal";
import { prefixCollision, releaseNaming } from "./naming";
import type { StepControl, StepFailure } from "./step";
import { holdRunLock } from "../run-lock";
import { holdWalletGate, type WalletGateHold } from "../wallet-gate.cts";

/** Host effects of one batch. Bootstrap supplies the real adapters. */
export interface BatchDependencies {
  provider: JsonRpcProvider;
  root: string;
  sha: string;
  originals: number;
  images: string | undefined;
  curatedBundle: string;
  /** Run a child to its end. When `control.signal` aborts, stop the child and still wait for it. */
  run(file: string, args: string[], control: StepControl): Promise<Result<void, StepFailure>>;
  /** Pause before the second attempt of an interrupted step; the third waits twice as long. */
  retryDelayMs: number;
  topUp(provider: JsonRpcProvider): Promise<TopUpEvidence>;
  /** Write `/demo/batches/<sha>/manifest.json` (partial when `stop` is set) and summarize it. */
  manifest(stop: Option<string>): Promise<ManifestReport>;
  now(): Date;
}

class BatchFailure extends Error {
  constructor(readonly code: string) { super(code); }
}

/** The batch keeps a stable code per step. */
async function guarded<T>(code: string, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (cause) { throw cause instanceof BatchFailure ? cause : new BatchFailure(code); }
}

function readJournal(file: string): Option<unknown> {
  if (!existsSync(file)) return none();
  return some(JSON.parse(readFileSync(file, "utf8")));
}

function save(file: string, value: BatchJournal, exclusive = false) {
  const text = JSON.stringify(value, null, 2) + "\n";
  if (exclusive) { writeFileSync(file, text, { flag: "wx", flush: true, mode: 0o600 }); return; }
  writeFileSync(file + ".tmp", text, { flush: true, mode: 0o600 });
  renameSync(file + ".tmp", file);
}

async function head(provider: JsonRpcProvider): Promise<ChainPoint> {
  const block = await provider.getBlock("latest");
  if (!block?.hash) throw new BatchFailure("BATCH_HEAD_UNAVAILABLE");
  return { number: block.number, hash: block.hash };
}

/** Everything a batch wrote sits above its start block. */
async function sameFork(provider: JsonRpcProvider, { start }: BatchJournal): Promise<boolean> {
  return (await provider.getBlock(start.number))?.hash === start.hash;
}

const metadata = z.object({ instanceId: hashSchema });
/** A restarted Anvil may have lost its latest blocks, even with the start block intact. */
const anvilInstance = async (provider: JsonRpcProvider) => metadata.parse(await provider.send("anvil_metadata", [])).instanceId;

/** Per originals or curated step in one run, counting the first attempt. */
const STEP_ATTEMPTS = 3;
interface Command { file: string; args: string[] }

/**
 * Every run that reached its journal records a manifest, partial when the run stopped early.
 * Without a journal there is nothing to describe; on a changed fork the receipts no longer belong to the batch.
 */
async function batchManifest(deps: BatchDependencies, run: BatchRun): Promise<ManifestReport> {
  if (run.status === "failed" && (run.phase === "unreserved" || run.code === "BATCH_FORK_CHANGED"))
    return { status: "unavailable", code: run.phase === "unreserved" ? "BATCH_NOT_RESERVED" : run.code };
  try { return await deps.manifest(run.status === "failed" ? some(run.code) : none()); }
  catch { return { status: "unavailable", code: "BATCH_MANIFEST_FAILED" }; }
}

/**
 * Append one release batch to the existing fork: reserve, top up the demo wallets,
 * seed the tagged originals, then the tagged curated
 * collection. Each phase is journaled before the next starts; a rerun for the same SHA resumes.
 * An interrupted originals or curated step is retried from its own journal within the run.
 * SIGTERM stops the running child, waits for it and ends the batch with BATCH_INTERRUPTED.
 * On staging, visitors share the fork: their submissions stay paused from before the first write until the last phase ends.
 */
export async function runBatch(deps: BatchDependencies): Promise<BatchOutcome> {
  const { provider, root, sha } = deps;
  let phase: BatchJournal["phase"] | "unreserved" = "unreserved";
  const fail = (error: unknown): BatchRun => ({ check: "demo-batch", status: "failed", sha, phase, code: failureCode(error) });
  const unlocked = (error: unknown): BatchOutcome =>
    ({ ...fail(error), manifest: { status: "unavailable", code: "BATCH_NOT_RESERVED" } });
  const naming = releaseNaming(sha, deps.originals);
  if (naming.kind === "error") return unlocked(naming.error);
  if (naming.value.kind !== "release") return unlocked("INVALID_RELEASE_SHA");
  const endpoint = batchEndpoint(process.env);
  if (endpoint.kind === "error") return unlocked(endpoint.error);
  const tag = naming.value.tag;
  const paths = batchPaths(root, tag.sha);
  mkdirSync(join(root, "batches"), { recursive: true });
  const held = await holdRunLock(paths.lock);
  if (held.kind === "error") return unlocked(held.error === "ACTIVE" ? "BATCH_ALREADY_ACTIVE" : "BATCH_LOCK_UNPROVEN");
  const lock = held.value;
  let gate: Option<WalletGateHold> = none();
  /** Ends the batch at the next safe point: a stop signal, a lost lock or a lost wallet gate. */
  let stop = lock.signal;
  const stopCode = () => lock.signal.aborted ? "BATCH_INTERRUPTED" : "BATCH_WALLET_GATE_LOST";
  const pauseSubmissions = async (rpc: string) => {
    const paused = await holdWalletGate(rpc, lock.signal);
    if (paused.kind === "error")
      throw new BatchFailure(paused.error === "STOPPED" ? "BATCH_INTERRUPTED" : "BATCH_WALLET_GATE_UNAVAILABLE");
    gate = some(paused.value);
    stop = AbortSignal.any([lock.signal, paused.value.signal]);
  };
  const resumeSubmissions = () => { if (gate.kind === "some") gate.value.release(); };
  // Child runners report their own details on stderr.
  const child = async (code: string, { file, args }: Command): Promise<"completed" | "interrupted" | "APP_BLOCK_UNAVAILABLE"> => {
    const result = await deps.run(file, args, { signal: stop, keeper: lock.keeper });
    if (result.kind === "ok") return "completed";
    switch (result.error) {
      case "stopped": throw new BatchFailure(stopCode());
      case "APP_FORK_MISMATCH": throw new BatchFailure(result.error);
      case "APP_BLOCK_UNAVAILABLE":
      case "interrupted": return result.error;
      case "failed": throw new BatchFailure(code);
    }
  };
  /** The runner continues from its journal, and refuses one that a receipt contradicts. `command` sees the latest journal. */
  const resumable = async (code: string, journal: BatchJournal, command: () => Command) => {
    const instance = await guarded(code, () => anvilInstance(provider));
    for (let attempt = 1; ; attempt++) {
      const result = await child(code, command());
      if (result === "completed") return;
      const reason = result === "interrupted" ? code : result;
      if (attempt === STEP_ATTEMPTS) throw new BatchFailure(reason);
      console.warn(reason + ": attempt " + attempt + " of " + STEP_ATTEMPTS + " was interrupted. Continuing from the journal.");
      try { await sleep(deps.retryDelayMs * attempt, undefined, { signal: stop }); }
      catch { throw new BatchFailure(stopCode()); }
      if (!await guarded(code, () => sameFork(provider, journal))) throw new BatchFailure("BATCH_FORK_CHANGED");
      if (await guarded(code, () => anvilInstance(provider)) !== instance) throw new BatchFailure(code);
    }
  };
  const curated = (mode: "seed" | "add"): Command =>
    ({ file: deps.curatedBundle, args: [mode, "--batch", tag.sha, "--originals", String(deps.originals)] });
  // The manifest is written while the lock is still held.
  const advance = async (): Promise<BatchRun> => { try {
    const recorded = readdirSync(join(root, "batches")).filter(name => /^[0-9a-f]{40}$/.test(name));
    const collision = prefixCollision(tag, recorded);
    if (collision.kind === "error") return fail(collision.error);
    const request = { tag, originals: deps.originals };
    let step = resumeBatch(readJournal(paths.journal), request);
    if (step.kind === "error") return fail(step.error);
    const resumed = step.value.kind !== "reserve";
    if (step.value.kind !== "reserve") phase = step.value.journal.phase;
    // A completed batch writes nothing, so it leaves visitors alone.
    if (endpoint.value.kind === "staging" && step.value.kind !== "done") await pauseSubmissions(endpoint.value.rpc);
    for (;;) {
      const current = step.value;
      if (current.kind !== "reserve") phase = current.journal.phase;
      if (stop.aborted && current.kind !== "done") return fail(stopCode());
      if (current.kind === "reserve") {
        mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
        const journal = reserveBatch(request, await head(provider), deps.now());
        save(paths.journal, journal, true);
        step = { kind: "ok", value: { kind: "top-up", journal } };
        continue;
      }
      if (!await sameFork(provider, current.journal)) return fail("BATCH_FORK_CHANGED");
      switch (current.kind) {
        case "top-up": {
          const journal = recordTopUp(current.journal, await guarded("BATCH_TOP_UP_FAILED", () => deps.topUp(provider)));
          save(paths.journal, journal);
          step = { kind: "ok", value: { kind: "originals", journal } };
          break;
        }
        case "originals": {
          const bot: Command = { file: "node_modules/.cache/fusion-demo/bot.cjs", args: ["--run", "--seed", "--batch", tag.sha,
            "--since", String(current.journal.start.number), "--state", paths.population,
            "--history", String(deps.originals), "--live-count", "0", ...(deps.images ? ["--images", deps.images] : [])] };
          await resumable("BATCH_ORIGINALS_FAILED", current.journal, () => bot);
          const journal = recordOriginals(current.journal, await head(provider));
          save(paths.journal, journal);
          step = { kind: "ok", value: { kind: "curated", journal } };
          break;
        }
        case "curated": {
          const started = () => existsSync(join(paths.curatedRun, "run.json"));
          await resumable("BATCH_CURATED_FAILED", current.journal, () => curated(started() ? "add" : "seed"));
          const journal = recordComplete(current.journal, await head(provider), deps.now());
          save(paths.journal, journal);
          step = { kind: "ok", value: { kind: "done", journal } };
          break;
        }
        case "done":
          return { check: "demo-batch", status: "complete", sha, resumed,
            start: current.journal.start.number, end: current.journal.end.number };
      }
    }
  } catch (error) {
    return fail(error);
  } };
  try {
    const run = await advance();
    // The manifest only reads.
    resumeSubmissions();
    return { ...run, manifest: await batchManifest(deps, run) };
  } finally {
    resumeSubmissions();
    await lock.release();
  }
}
