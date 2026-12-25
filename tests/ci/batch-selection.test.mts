import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { batchChanges } from "../../scripts/deploy/batch-selection.mjs";
import { completedBatchSource, parseCompletedBatch } from "../../scripts/deploy/staging-populate.mjs";
import { changedFiles } from "../../scripts/deploy/staging-release.mjs";
import { recordComplete, recordOriginals, recordTopUp, reserveBatch, type BatchJournal } from "../../scripts/demo/batch/journal.js";
import { releaseTag } from "../../scripts/demo/batch/naming.js";

test("contracts, demo code and the data a batch mints from call for a batch", () => {
  const files = ["contracts/contracts/FusionVault.sol", "scripts/contracts/base-fork.cts", "scripts/demo/curated/recipes.ts",
    "frontend/src/fusion/live/demoPopulation.ts", "backend/src/catalog/approvedLaunches.json", "backend/src/catalog/cstockPools.json",
    "frontend/config/base-usdt-route.json", "frontend/config/demo-images.json"];
  for (const file of files) assert.deepEqual(batchChanges(["docs/DEMO.md", file]), [file]);
});

test("backend, UI, shared, deployment, test and documentation changes alone do not", () => {
  assert.deepEqual(batchChanges(["backend/src/main.ts", "backend/src/catalog/approvedLaunches.ts", "frontend/src/fusion/index/client.ts",
    "frontend/src/fusion/live/valuation.ts", "frontend/src/config/publicEnv.ts", "frontend/src/config/env.ts", "packages/fusion-read/src/spot.ts", "scripts/deploy/staging-release.mts",
    "frontend/src/config/constants.ts", "frontend/src/config/logger.ts", "tests/unit/demo/release-batch.test.cts", "docs/contracts/notes.md", "docker/Dockerfile", ".github/workflows/validate.yml",
    "package-lock.json"]), []);
  assert.deepEqual(batchChanges([]), []);
});

test("every file bundled into the batch job counts, except shared application code", async () => {
  const entries = [...readFileSync("docker/Dockerfile", "utf8").matchAll(/esbuild \.\.\/(scripts\/demo\/\S+)/g)].map(match => match[1]);
  assert.equal(entries.length, 3, "the job's bundles");
  const { metafile } = await build({ entryPoints: entries, bundle: true, platform: "node", packages: "external", write: false,
    outdir: "unwritten", metafile: true, logLevel: "error" });
  const inputs = Object.keys(metafile.inputs);
  assert.ok(inputs.includes("scripts/demo/batch/driver.ts") && inputs.includes("backend/src/catalog/cstockPools.json"));
  const counted = new Set(batchChanges(inputs));
  const application = /^(?:frontend\/src\/fusion|packages\/[a-z-]+\/src|scripts\/lib)\/(?!.*demo)/i;
  // Named one by one: another settings file could decide what a batch mints. The approval check in live/ reads the browser's settings.
  // The server's settings only reach the frontend's own routes. A batch asks the running app over HTTP and names its deployment files itself.
  // The constants name what the application modules in live/ and index/ used to write themselves, and those don't count either.
  // The logger only writes what happened.
  const settings = ["frontend/src/config/publicEnv.ts", "frontend/src/config/env.ts", "frontend/src/config/constants.ts",
    "frontend/src/config/logger.ts"];
  assert.deepEqual(inputs.filter(file => !counted.has(file) && !application.test(file) && !settings.includes(file)), [],
    "a new demo input needs a rule in scripts/deploy/batch-selection.mts");
});

test("the comparison reports both paths of a rename and unquoted names, and fails for an unknown commit", async () => {
  const repository = mkdtempSync(path.join(tmpdir(), "batch-diff-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    git("init", "--quiet");
    mkdirSync(path.join(repository, "contracts"));
    mkdirSync(path.join(repository, "docs"));
    writeFileSync(path.join(repository, "contracts/Old.sol"), "contract Old {}\n");
    git("add", "."); git("commit", "--quiet", "-m", "one");
    const base = git("rev-parse", "HEAD");
    renameSync(path.join(repository, "contracts/Old.sol"), path.join(repository, "docs/Old.sol"));
    writeFileSync(path.join(repository, "contracts/Café.sol"), "contract Cafe {}\n");
    git("add", "."); git("commit", "--quiet", "-m", "two");
    const files = await changedFiles(base, git("rev-parse", "HEAD"), repository);
    assert(files.kind === "ok");
    assert.deepEqual(files.value.sort(), ["contracts/Café.sol", "contracts/Old.sol", "docs/Old.sol"]);
    assert.equal((await changedFiles("9".repeat(40), "HEAD", repository)).kind, "error");
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
function journals(digit: string, end: number, endHash = hash(end)) {
  const tag = releaseTag(digit.repeat(40));
  assert(tag.kind === "ok");
  const now = new Date("2026-12-24T00:00:00.000Z"), start = { number: end - 10, hash: hash(end - 10) };
  const funded = recordTopUp(reserveBatch({ tag: tag.value, originals: 96, curated: 36 }, start, now), { block: start, wallets: [], receipts: [] });
  const interrupted = recordOriginals(funded, start);
  return { interrupted, complete: recordComplete(interrupted, { number: end, hash: endHash }, now) };
}

/** Runs the host program against real journals and a loopback chain whose block n has hash(n). */
async function lastCompleted(saved: readonly (BatchJournal | { sha: string; raw: string })[], broken = false, limit = "32") {
  const root = mkdtempSync(path.join(tmpdir(), "batch-journals-"));
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", chunk => { text += chunk; }).on("end", () => {
      const { id, params } = JSON.parse(text);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(broken ? { id, error: { code: -1 } } : { id, result: { hash: hash(Number(params[0])) } }));
    });
  });
  try {
    for (const journal of saved) {
      mkdirSync(path.join(root, "batches", journal.sha), { recursive: true });
      writeFileSync(path.join(root, "batches", journal.sha, "batch.json"), "raw" in journal ? journal.raw : JSON.stringify(journal));
    }
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address === "object");
    const source = completedBatchSource(path.join(root, "batches"), `http://127.0.0.1:${address.port}`);
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=commonjs", "-e", source],
      { timeout: 20_000, env: { ...process.env, ANVIL_PRUNE_HISTORY: limit } });
    return parseCompletedBatch(stdout);
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
}
const found = (digit: string) => ({ kind: "ok", value: { completed: { kind: "some", value: digit.repeat(40) }, historyBounded: true } });

test("the last completed batch is the newest one this fork still contains", async () => {
  const older = journals("a", 100).complete, newer = journals("b", 200).complete;
  assert.deepEqual(await lastCompleted([newer, older]), found("b"));
  // An interrupted, unreadable or misplaced journal is not a completed batch.
  assert.deepEqual(await lastCompleted([older, journals("c", 300).interrupted, { sha: "d".repeat(40), raw: "{" },
    { sha: "e".repeat(40), raw: JSON.stringify(newer) }]), found("a"));
  // The journal outlives its blocks when the chain is restored to an earlier state.
  assert.deepEqual(await lastCompleted([older, journals("f", 300, hash(999)).complete]), found("a"));
});

test("no completed batch is an answer, while an unreadable chain or output is an error", async () => {
  const nothing = { kind: "ok", value: { completed: { kind: "none" }, historyBounded: true } };
  assert.deepEqual(await lastCompleted([]), nothing);
  assert.deepEqual(await lastCompleted([journals("a", 100).interrupted]), nothing);
  assert.deepEqual(await lastCompleted([], false, ""), { kind: "ok", value: { completed: { kind: "none" }, historyBounded: false } });
  await assert.rejects(lastCompleted([journals("a", 100).complete], true));
  for (const text of ["", "null", "{}", '{"sha":null}', '{"sha":"main","historyBounded":true}', '{"sha":null,"historyBounded":true,"extra":1}'])
    assert.deepEqual(parseCompletedBatch(text), { kind: "error", error: { code: "COMPLETED_BATCH_INVALID" } });
});
