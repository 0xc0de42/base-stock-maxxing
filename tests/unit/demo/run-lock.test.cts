import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describeRunLockError, holdRunLock } from "../../../scripts/demo/run-lock";

const source = (file: string) => JSON.stringify(resolve(__dirname, "../../../scripts/demo", file));
/** Holds the lock until it is stopped, or for as long as its child runs. */
const ownerProgram = `
const { holdRunLock } = require(${source("run-lock.ts")});
const { runStep } = require(${source("batch/step.ts")});
(async () => {
  const [file, child] = process.argv.slice(2);
  const held = await holdRunLock(file);
  if (held.kind === "error") throw new Error(held.error);
  const { signal, keeper, release } = held.value;
  console.log("held");
  if (child) {
    const result = await runStep(child, [], { signal, keeper });
    console.log("child " + (result.kind === "ok" ? "completed" : result.error));
  } else await new Promise(done => signal.addEventListener("abort", done));
  await release();
  console.log("released");
})();`;
/** Finishes its work after SIGTERM, like a runner that has a block in flight. */
const childProgram = `
process.on("SIGTERM", () => setTimeout(() => { console.log("block finished"); process.exit(1); }, 100));
setInterval(() => {}, 1000);
console.log("writing " + process.pid);`;

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "fusion-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const volume = join(root, "volume");
  mkdirSync(volume);
  const owner = join(root, "owner.cjs"), child = join(root, "child.cjs");
  writeFileSync(owner, ownerProgram);
  writeFileSync(child, childProgram);
  const file = join(volume, "runner.lock");
  return { volume, file, async start(...args: "child"[]) {
    const run = spawn(process.execPath, [owner, file, ...args.map(() => child)], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => { run.kill("SIGKILL"); });
    let output = "";
    run.stdout.on("data", chunk => { output += String(chunk); });
    const ended = once(run, "exit");
    const line = async (pattern: RegExp) => {
      for (let match = pattern.exec(output); ; match = pattern.exec(output)) {
        if (match) return match;
        await once(run.stdout, "data", { signal: AbortSignal.timeout(20_000) });
      }
    };
    await line(/^held$/m);
    return { run, ended, line, output: () => output };
  } };
}

test("a live owner keeps its lock, and a killed owner's lock is recovered", async t => {
  const f = fixture(t);
  const owner = await f.start();
  const before = readFileSync(f.file, "utf8");
  assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "ACTIVE" });
  assert.equal(readFileSync(f.file, "utf8"), before);

  owner.run.kill("SIGKILL");
  await owner.ended;
  assert.equal(existsSync(f.file), true, "a forced stop leaves the lock file behind");
  const next = await holdRunLock(f.file);
  assert(next.kind === "ok");
  assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "ACTIVE" }, "the recovered lock protects its new owner");
  await next.value.release();
  assert.deepEqual(readdirSync(f.volume), []);
});

test("the lock outlives a killed owner while its child can still write", async t => {
  const f = fixture(t);
  const owner = await f.start("child");
  const child = Number((await owner.line(/^writing (\d+)$/m))[1]);
  t.after(() => { try { process.kill(child, "SIGKILL"); } catch { /* It has ended. */ } });
  owner.run.kill("SIGKILL");
  await owner.ended;
  assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "ACTIVE" });
  process.kill(child, "SIGKILL");
  const next = await holdRunLock(f.file);
  assert(next.kind === "ok");
  await next.value.release();
});

test("SIGTERM reaches the child, and the lock is removed only after the child ends", async t => {
  const f = fixture(t);
  const owner = await f.start("child");
  await owner.line(/^writing \d+$/m);
  owner.run.kill("SIGTERM");
  assert.deepEqual(await owner.ended, [0, null]);
  assert.match(owner.output(), /block finished\nchild stopped\nreleased\n$/);
  assert.deepEqual(readdirSync(f.volume), []);
});

test("a run that loses its kernel lock is told to stop", async t => {
  const f = fixture(t);
  const held = await holdRunLock(f.file);
  assert(held.kind === "ok" && held.value.keeper);
  const stopped = once(held.value.signal, "abort", { signal: AbortSignal.timeout(10_000) });
  held.value.keeper.end();
  await stopped;
  await held.value.release();
  assert.deepEqual(readdirSync(f.volume), []);
});

test("a lock whose owner cannot be proven gone is refused and left untouched", async t => {
  const f = fixture(t);
  const listeners = process.listenerCount("SIGTERM");
  const unguarded = JSON.stringify({ version: 1, guard: "none", pid: 1, startedAt: "2026-12-24T00:00:00.000Z" });
  // The first is what earlier versions wrote: a process number, which means nothing in another container.
  for (const content of ["4242", "", unguarded]) {
    writeFileSync(f.file, content);
    assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "UNPROVEN" });
    assert.equal(readFileSync(f.file, "utf8"), content);
  }
  assert.deepEqual(readdirSync(f.volume), ["runner.lock"]);
  assert.equal(process.listenerCount("SIGTERM"), listeners, "a refused run keeps no signal handler");
  assert.match(describeRunLockError(f.file, "UNPROVEN"), /already active.*runner\.lock/);
});

test("without flock the lock still excludes other runs, but is never recovered", async t => {
  const f = fixture(t);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = f.volume;
  const held = await holdRunLock(f.file);
  assert(held.kind === "ok");
  assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "UNPROVEN" });
  process.env.PATH = path;
  assert.deepEqual(await holdRunLock(f.file), { kind: "error", error: "UNPROVEN" }, "a run with flock cannot see this owner");
  await held.value.release();
  assert.deepEqual(readdirSync(f.volume), []);
});
