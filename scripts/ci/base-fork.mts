/** GitHub-hosted, isolated Base fork acceptance. Never attaches to the AWS staging node. */
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { FetchRequest, JsonRpcProvider } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import pin from "../../contracts/config/base-fork.json" with { type: "json" };
import frontendInventory from "../../tests/baselines/frontend.json" with { type: "json" };
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { prepareBaseAnvil } from "../demo/base-anvil.cts";
import { liveTapEvidence, publicEvidence, redactedDiagnostic, type LiveTapEvidence, type PublicEvidence } from "./fork-evidence.mts";

export interface ForkFailure { phase: string; code: string; }
type Check = Result<true, ForkFailure>;
const ids = "W1 T1 M1 W2 W3 T2 T3 M2 M3 L1 L2 L3 L4 I1 I2 I3 N1 N2 N3 R1 R2 R3 S1 S2 S3 X1 X2 X3 MX1 MX2 MX3 MX4 MX5".split(" ");
const hash = z.string().regex(/^0x[0-9a-f]{64}$/i);
const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
const fail = (phase: string, code: string): Check => err({ phase, code });

/** Runtime pin files identify upstream Base, while the execution config stays chain 31337. */
export function writeNativePin(file: string): void {
  const runtime = parseBasePin({ chainId: pin.upstreamChainId, blockNumber: pin.blockNumber, blockHash: pin.blockHash });
  if (runtime.kind === "error") throw new Error("INVALID_CI_BASE_PIN");
  writeFileSync(file, JSON.stringify(runtime.value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

/** Attempt both project removals after any setup, test, or cleanup failure. */
export async function withDisposableForks(
  projects: readonly string[],
  work: () => Promise<Check>,
  remove: (project: string) => Check | Promise<Check>,
): Promise<{ work: Check; cleanup: ForkFailure[] }> {
  if (projects.length !== 2 || new Set(projects).size !== 2 ||
      !projects.every(project => /^fusion-ci-[1-9]\d*-[1-9]\d*-(native|v6)$/.test(project))) {
    return { work: fail("preflight", "INVALID_DISPOSABLE_PROJECT"), cleanup: [] };
  }
  let outcome: Check;
  const cleanup: ForkFailure[] = [];
  try {
    outcome = await work();
  } catch {
    outcome = fail("orchestration", "UNEXPECTED_FORK_FAILURE");
  } finally {
    for (const project of [...projects].reverse()) {
      try {
        const removed = await remove(project);
        if (removed.kind === "error") cleanup.push(removed.error);
      } catch {
        cleanup.push({ phase: "cleanup", code: "PROJECT_CLEANUP_FAILED" });
      }
    }
  }
  return { work: outcome, cleanup };
}

function request(env: NodeJS.ProcessEnv, event: unknown): Result<{ run: string; attempt: string; upstream: string }, ForkFailure> {
  const inputs = z.object({
    GITHUB_ACTIONS: z.literal("true"), RUNNER_OS: z.literal("Linux"),
    GITHUB_RUN_ID: z.string().regex(/^[1-9]\d*$/), GITHUB_RUN_ATTEMPT: z.string().regex(/^[1-9]\d*$/),
    GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    BASE_FORK_UPSTREAM_RPC_URL: z.string().url(),
  }).safeParse(env);
  if (!inputs.success || process.platform !== "linux" || process.versions.node.split(".")[0] !== "22")
    return err({ phase: "preflight", code: "GITHUB_UBUNTU_NODE22_AND_ARCHIVE_REQUIRED" });
  if (env.RUNNER_ENVIRONMENT && env.RUNNER_ENVIRONMENT !== "github-hosted")
    return err({ phase: "preflight", code: "GITHUB_HOSTED_RUNNER_REQUIRED" });
  if (!readFileSync("/etc/os-release", "utf8").includes('VERSION_ID="24.04"'))
    return err({ phase: "preflight", code: "UBUNTU_24_REQUIRED" });
  const upstream = new URL(inputs.data.BASE_FORK_UPSTREAM_RPC_URL);
  if (upstream.protocol !== "https:" || upstream.hostname.endsWith(".invalid") || upstream.username || upstream.password || upstream.hash)
    return err({ phase: "preflight", code: "ARCHIVE_HTTPS_REQUIRED" });
  const pr = z.object({
    action: z.enum(["opened", "reopened", "synchronize"]),
    pull_request: z.object({
      draft: z.boolean(),
      head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
      base: z.object({ ref: z.literal("master"), repo: z.object({ full_name: z.string() }) }),
    }),
  }).safeParse(event);
  const trustedPr = env.GITHUB_EVENT_NAME === "pull_request" && pr.success &&
    pr.data.pull_request.head.repo.full_name === inputs.data.GITHUB_REPOSITORY &&
    pr.data.pull_request.base.repo.full_name === inputs.data.GITHUB_REPOSITORY;
  // Base fork acceptance runs on master merges, the weekly schedule and manual master runs, not on PRs.
  const master = (env.GITHUB_EVENT_NAME === "push" || env.GITHUB_EVENT_NAME === "workflow_dispatch" ||
    env.GITHUB_EVENT_NAME === "schedule") && env.GITHUB_REF === "refs/heads/master";
  if (!trustedPr && !master)
    return err({ phase: "preflight", code: "TRUSTED_OPEN_PR_OR_MASTER_REQUIRED" });
  return ok({ run: inputs.data.GITHUB_RUN_ID, attempt: inputs.data.GITHUB_RUN_ATTEMPT, upstream: upstream.href });
}

function tail(file: string) {
  const size = statSync(file).size;
  const count = Math.min(size, 65536);
  const buffer = Buffer.alloc(count);
  const descriptor = openSync(file, "r");
  try { readSync(descriptor, buffer, 0, count, size - count); } finally { closeSync(descriptor); }
  const text = buffer.toString("utf8");
  if (size <= count) return text;
  const newline = text.indexOf("\n");
  return newline < 0 ? "" : text.slice(newline + 1);
}

function load(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}
function provider(endpoint: string) {
  const request = new FetchRequest(endpoint);
  request.timeout = 30000;
  request.setThrottleParams({ maxAttempts: 1 });
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1, batchMaxCount: 1, pollingInterval: 100 });
}
async function archiveCheck(endpoint: string): Promise<Check> {
  const rpc = provider(endpoint);
  try {
    if ((await rpc.getNetwork()).chainId !== BigInt(pin.upstreamChainId) ||
        (await rpc.getBlock(pin.blockNumber))?.hash !== pin.blockHash ||
        await rpc.getCode(pin.settlementToken, pin.blockNumber) === "0x" ||
        BigInt(await rpc.call({ to: pin.settlementToken, data: "0x313ce567", blockTag: pin.blockNumber })) !== 6n)
      return fail("archive", "PINNED_BASE_STATE_UNAVAILABLE");
    return ok(true);
  } catch { return fail("archive", "PINNED_BASE_ARCHIVE_READ_FAILED"); }
  finally { rpc.destroy(); }
}
async function pristineFork(endpoint: string): Promise<Check> {
  const rpc = provider(endpoint);
  try {
    const info = z.object({ forkConfig: z.object({ forkBlockNumber: z.coerce.number() }) })
      .safeParse(await rpc.send("anvil_nodeInfo", []));
    return info.success && info.data.forkConfig.forkBlockNumber === pin.blockNumber &&
      (await rpc.getNetwork()).chainId === BigInt(pin.chainId) &&
      (await rpc.getBlock("latest"))?.hash === pin.blockHash ? ok(true) : fail("fork-start", "PRISTINE_PIN_REQUIRED");
  } catch { return fail("fork-start", "LOCAL_FORK_READ_FAILED"); }
  finally { rpc.destroy(); }
}

async function main() {
  const selected = request(process.env, load(process.env.GITHUB_EVENT_PATH ?? ""));
  if (selected.kind === "error") {
    console.error(selected.error.code);
    process.exitCode = 1;
    return;
  }
  const { run: runId, attempt, upstream } = selected.value;
  const root = process.cwd();
  const base = "fusion-ci-" + runId + "-" + attempt;
  const nativeProject = base + "-native";
  const v6Project = base + "-v6";
  const privateDir = resolve("test-results/base-fork-private", runId + "-" + attempt);
  const nativeDir = resolve(privateDir, "native");
  const caseDir = resolve(privateDir, "cases");
  const safeDir = resolve("test-results/base-fork-evidence");
  const manifest = resolve(nativeDir, "manifest.json");
  const nativePin = resolve(nativeDir, "base-pin.json");
  const v6Dir = resolve("test-results/v6-browser");
  if (existsSync(privateDir) || existsSync(safeDir) || existsSync(v6Dir)) {
    console.error("FRESH_RUNNER_CHECKOUT_REQUIRED");
    process.exitCode = 1;
    return;
  }
  mkdirSync(nativeDir, { recursive: true, mode: 0o700 });
  mkdirSync(caseDir, { recursive: true, mode: 0o700 });
  mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  writeNativePin(nativePin);
  const env: NodeJS.ProcessEnv = {
    ...parseEnv(readFileSync(".env.example", "utf8")), ...process.env,
    ENV: "STAGING", BASE_FORK_UPSTREAM_RPC_URL: upstream,
    COMPOSE_PROJECT_NAME: nativeProject, FUSION_CI_FIXTURE_DIR: nativeDir,
    RPC_URL: "http://127.0.0.1:18545", FRONTEND_URL: "http://127.0.0.1:3102",
    FUSION_BASE_FORK_FILE: nativePin,
    FUSION_DEPLOYMENT_FILE: manifest,
    PATH: resolve(".demo-local/base-foundry") + ":" + (process.env.PATH ?? ""),
    QA_EVIDENCE_DIR: caseDir, QA_CASE_TIMEOUT_MS: "600000",
    ALTERNATE_WALLET_RPC_URL: "http://127.0.0.1:18548",
    QA_PREPARE_ISSUANCE_INVENTORY: "1",
  };
  // The native/V6 fixtures exercise the original local runtime. Split deployment
  // selection is tested separately and must not leak in from a staging job.
  delete env.APP_ENV;
  delete env.QUICK_BUY_TEST_FORK_PORT;
  delete env.USDT_TEST_FORK_PORT;
  const localEnv = { ...env };
  delete localEnv.BASE_FORK_UPSTREAM_RPC_URL;
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("INVALID_REVISION");
  const cases: Record<string, PublicEvidence> = Object.fromEntries(ids.map(id => [id, { status: "pending", receipts: [] }]));
  const checks: Record<string, PublicEvidence> = {};
  const liveTests: Record<string, LiveTapEvidence> = {};
  const diagnostics: { phase: string; lines: string[] }[] = [];
  const phases: { phase: string; status: "passed" | "failed" }[] = [];
  let sequence = 0;
  let lastLog = "";
  const deadline = Date.now() + 120 * 60000;
  let cancelled = false;
  let killCurrent: (() => void) | undefined;
  const cancel = () => { cancelled = true; killCurrent?.(); };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  async function command(phase: string, program: string, args: string[], settings = localEnv, timeout = 20 * 60000): Promise<Check> {
    const cleanup = phase.startsWith("cleanup-");
    if (!cleanup && cancelled) return fail(phase, "FORK_RUN_CANCELLED");
    const remaining = cleanup ? 3 * 60000 : Math.min(timeout, deadline - Date.now());
    if (remaining <= 0) return fail(phase, "FORK_RUN_BUDGET_EXHAUSTED");
    console.log("Base fork:", phase);
    const file = resolve(privateDir, String(++sequence).padStart(2, "0") + "-" + phase + ".log");
    const fd = openSync(file, "wx", 0o600);
    let timedOut = false;
    let groupFailure = false;
    let result: { status: number | null; error: boolean };
    try {
      result = await new Promise(resolveResult => {
        const child = spawn(program, args, { cwd: root, env: settings, stdio: ["ignore", fd, fd], detached: true });
        const stop = () => {
          if (!child.pid) return;
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (cause) {
            if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) {
              groupFailure = true;
              child.kill("SIGKILL");
            }
          }
        };
        killCurrent = stop;
        const timer = setTimeout(() => { timedOut = true; stop(); }, remaining);
        let error = false;
        child.once("error", () => { error = true; });
        child.once("close", status => {
          clearTimeout(timer);
          stop(); // No background descendant may outlive its phase and recreate a disposed stack.
          resolveResult({ status, error });
        });
      });
    } finally { killCurrent = undefined; closeSync(fd); }
    lastLog = file;
    const passed = !result.error && !timedOut && !groupFailure && result.status === 0 && (cleanup || !cancelled);
    phases.push({ phase, status: passed ? "passed" : "failed" });
    if (!passed) diagnostics.push({ phase, lines: redactedDiagnostic(tail(file), upstream) });
    return passed ? ok(true) : fail(phase, timedOut ? "COMMAND_TIMEOUT" : "COMMAND_FAILED");
  }
  const script = (phase: string, file: string, args: string[] = [], settings = localEnv, timeout?: number) =>
    command(phase, process.execPath, ["--import", "./scripts/register.mjs", file, ...args], settings, timeout);
  const compose = (phase: string, project: string, file: string, args: string[]) =>
    command(phase, "docker", ["compose", "-p", project, "-f", file, ...args], env);
  function collectCases(): Check {
    const directories = readdirSync(caseDir).filter(name => name.startsWith("fork-"));
    if (directories.length !== 1) return fail("native-cases", "SCENARIO_EVIDENCE_MISSING");
    const directory = resolve(caseDir, directories[0]);
    const summary = z.record(z.string(), z.enum(["passed", "failed", "blocked", "pending"])).safeParse(load(resolve(directory, "summary.json")));
    if (!summary.success || Object.keys(summary.data).sort().join() !== [...ids].sort().join())
      return fail("native-cases", "EXPECTED_33_SCENARIOS_REQUIRED");
    let missing = false;
    let mismatch = false;
    for (const id of ids) {
      const file = resolve(directory, id, id === "M1" ? "M1.json" : "result.json");
      if (!existsSync(file)) {
        cases[id] = { status: "unavailable", code: "CASE_EVIDENCE_MISSING", receipts: [] };
        missing = true;
      } else {
        const raw = load(file);
        cases[id] = publicEvidence(raw);
        mismatch ||= cases[id].status !== summary.data[id];
        const diagnostic = z.object({ error: z.string() }).safeParse(raw);
        if (cases[id].status !== "passed" && diagnostic.success)
          diagnostics.push({ phase: "case-" + id, lines: redactedDiagnostic(diagnostic.data.error, upstream) });
      }
      const runnerError = resolve(directory, id, "runner-error.txt");
      if (existsSync(runnerError))
        diagnostics.push({ phase: "runner-" + id, lines: redactedDiagnostic(tail(runnerError), upstream) });
    }
    if (missing) return fail("native-cases", "CASE_EVIDENCE_MISSING");
    if (mismatch) return fail("native-cases", "SCENARIO_STATUS_MISMATCH");
    return Object.values(cases).every(item => item.status === "passed") ? ok(true) : fail("native-cases", "SCENARIO_FAILED_OR_BLOCKED");
  }
  async function work(): Promise<Check> {
    let result = await archiveCheck(upstream);
    if (result.kind === "error") return result;
    checks.archive = { status: "passed", receipts: [] };
    prepareBaseAnvil();
    result = await command("export-contracts", "npm", ["--prefix", "contracts", "run", "export"]);
    if (result.kind === "error") return result;
    result = await compose("build-native", nativeProject, "docker/ci-fork.compose.yaml", ["build", "backend"]);
    if (result.kind === "error") return result;
    result = await compose("start-forks", nativeProject, "docker/ci-fork.compose.yaml",
      ["up", "-d", "--wait", "--no-recreate", "anvil", "usdt", "alternate"]);
    if (result.kind === "error") return result;
    for (const endpoint of ["http://127.0.0.1:18545", "http://127.0.0.1:18547"]) {
      result = await pristineFork(endpoint);
      if (result.kind === "error") return result;
    }
    result = await command("usdt-live", "npm", ["--prefix", "contracts", "test", "--", "test/usdt-router-fork.js"],
      { ...localEnv, USDT_TEST_FORK_PORT: "18547" });
    if (result.kind === "error") return result;
    const usdt = readFileSync(lastLog, "utf8").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
    if (!/\b1 passing\b/.test(usdt) || /\b[1-9]\d* pending\b/.test(usdt))
      return fail("usdt-live", "LIVE_TEST_DID_NOT_EXECUTE");
    checks.usdt = { status: "passed", receipts: [] };
    const fills = /Fork mint (0x[0-9a-f]{64}) spent \d+ raw USDT\. Redeem (0x[0-9a-f]{64}) paid \d+ raw USDT\./i.exec(usdt);
    if (!fills) return fail("usdt-live", "LIVE_RECEIPT_EVIDENCE_REQUIRED");
    const stableRpc = provider("http://127.0.0.1:18547");
    try {
      for (const transaction of fills.slice(1)) {
        const receipt = await stableRpc.getTransactionReceipt(transaction);
        if (receipt?.status !== 1 || (await stableRpc.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash)
          return fail("usdt-live", "LIVE_RECEIPT_MISMATCH");
        checks.usdt.receipts.push({ hash: receipt.hash, block: receipt.blockNumber, blockHash: receipt.blockHash, status: 1 });
      }
    } catch { return fail("usdt-live", "LIVE_RECEIPT_UNAVAILABLE"); }
    finally { stableRpc.destroy(); }

    result = await script("deploy-native", "scripts/contracts/deploy-local.cts", ["--venue", "clanker", "--typed-routes", "--manifest", manifest]);
    if (result.kind === "error") return result;
    result = await script("verify-native", "scripts/contracts/deploy-local.cts", ["--venue", "clanker", "--verify", "--manifest", manifest]);
    if (result.kind === "error") return result;
    const rpc = provider("http://127.0.0.1:18545");
    try {
      const wallets = z.array(address).min(20).parse(await rpc.send("eth_accounts", []));
      for (const index of [2, 3]) {
        result = await script("fund-account-" + index, "scripts/contracts/fund-local.cts", [
          pin.settlementToken, "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB", "1000000", wallets[index],
        ]);
        if (result.kind === "error") return result;
      }
    } finally { rpc.destroy(); }
    result = await compose("start-native-app", nativeProject, "docker/ci-fork.compose.yaml",
      ["up", "-d", "--no-deps", "--no-build", "--wait", "backend", "frontend"]);
    if (result.kind === "error") return result;
    const configuration = await fetch("http://127.0.0.1:3102/api/config", { redirect: "error", signal: AbortSignal.timeout(30000) });
    const selected = z.object({ configured: z.literal(true), localWalletRpc: z.literal("http://127.0.0.1:18545") })
      .safeParse(await configuration.json());
    if (!configuration.ok || !selected.success) return fail("native-config", "APP_WALLET_FORK_MISMATCH");
    const markets = resolve(nativeDir, "markets.json");
    const history = resolve(nativeDir, "history.json");
    result = await script("seed-native", "tests/fork/seed-fork.mts", [markets]);
    if (result.kind === "error") return result;
    result = await script("seed-history", "tests/fork/seed-fork.mts", [history, markets]);
    if (result.kind === "error") return result;
    const market = z.object({ clanker: z.object({ token: address }) }).parse(load(markets));
    const window = z.object({ clanker: z.object({ token: address, tradedToken: address }) }).parse(load(history));
    const scenarioEnv: NodeJS.ProcessEnv = {
      ...localEnv, CLANKER_TEST_MARKET_TOKEN: market.clanker.token,
      CLANKER_TEST_TRADED_MARKET: window.clanker.tradedToken, CLANKER_TEST_EMPTY_MARKET: window.clanker.token,
    };
    result = await command("quick-buy-live", process.execPath,
      ["--import", "./scripts/register.mjs", "--test", "--test-reporter=tap", "tests/unit/frontend/live-quick-buy-routes.test.mts"],
      { ...scenarioEnv, QUICK_BUY_TEST_FORK_PORT: "18545", QUICK_BUY_TEST_MANIFEST: manifest });
    if (result.kind === "error") return result;
    const quickBuyNames = frontendInventory.cases.filter(item => item.file === "live-quick-buy-routes.test").map(item => item.name);
    liveTests.quickBuy = liveTapEvidence(readFileSync(lastLog, "utf8"), quickBuyNames);
    if (liveTests.quickBuy.status !== "passed")
      return fail("quick-buy-live", "LIVE_TEST_DID_NOT_EXECUTE");
    checks.quickBuy = { status: "passed", receipts: [] };
    result = await command("native-cases", "npm", ["run", "qa:fork", "--", "ALL"], scenarioEnv, 75 * 60000);
    const evidence = collectCases();
    if (result.kind === "error") return result;
    if (evidence.kind === "error") return evidence;
    result = await compose("cleanup-native-after-cases", nativeProject, "docker/ci-fork.compose.yaml",
      ["down", "--volumes", "--remove-orphans"]);
    if (result.kind === "error") return result;

    const v6Env: NodeJS.ProcessEnv = {
      ...env, RPC_URL: "http://127.0.0.1:18546", FRONTEND_URL: "http://127.0.0.1:3100",
      FUSION_BASE_FORK_FILE: resolve(v6Dir, "base-pin.json"), DISPOSABLE_VAULT_FORK: "1",
      FUSION_DEPLOYMENT_FILE: resolve(v6Dir, "manifest.json"), COMPOSE_PROJECT_NAME: v6Project,
    };
    result = await command("v6-acceptance", "npm", ["run", "demo:v6", "--", "accept", "--project", v6Project], v6Env, 35 * 60000);
    if (result.kind === "error") return result;
    const funding = z.object({
      instance: hash, receipts: z.array(z.object({ address, hash, block: z.number().int().positive() })).length(3),
    }).safeParse(load(resolve(v6Dir, "funding.json")));
    if (!funding.success) return fail("v6-funding", "ONLY_THREE_TEST_WALLETS_REQUIRED");
    checks.v6Funding = publicEvidence({ status: "passed", receipts: funding.data.receipts });
    const instance = resolve(v6Dir, funding.data.instance);
    checks.v6Browser = publicEvidence(load(resolve(instance, "browser/result.json")));
    checks.v6Operator = publicEvidence(load(resolve(instance, "operator/report.json")));
    checks.v6Closeout = publicEvidence(load(resolve(instance, "operator/closeout.json")));
    if (checks.v6Browser.status !== "passed" || checks.v6Operator.status !== "verified" || checks.v6Closeout.status !== "verified")
      return fail("v6-acceptance", "VERIFIED_V6_EVIDENCE_REQUIRED");
    result = await command("v6-replay", "npm", ["run", "demo:v6", "--", "accept", "--project", v6Project], v6Env, 5 * 60000);
    if (result.kind === "error") return result;
    checks.v6Replay = { status: "passed", receipts: [] };
    return ok(true);
  }
  const outcome = await withDisposableForks([nativeProject, v6Project], work, project =>
    compose("cleanup-" + (project === nativeProject ? "native" : "v6"), project,
      project === nativeProject ? "docker/ci-fork.compose.yaml" : "docker/v6-browser.compose.yaml",
      ["down", "--volumes", "--remove-orphans"]));
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
  const passed = !cancelled && outcome.work.kind === "ok" && outcome.cleanup.length === 0;
  writeFileSync(resolve(safeDir, "summary.json"), JSON.stringify({
    version: 1, revision, runId, attempt, environment: "STAGING", runner: "ubuntu-24.04", node: 22,
    pin: { chainId: pin.chainId, upstreamChainId: pin.upstreamChainId, blockNumber: pin.blockNumber, blockHash: pin.blockHash },
    status: passed ? "passed" : "failed", cancelled, phases, checks, liveTests, cases,
    ...(outcome.work.kind === "error" ? { failure: outcome.work.error } : {}), cleanup: outcome.cleanup,
    disclosure: "Disposable local forks only; V6 closeout tests snapshot restoration, not serialized staging restart.",
  }, null, 2) + "\n", { mode: 0o600 });
  if (diagnostics.length)
    writeFileSync(resolve(safeDir, "diagnostics.json"), JSON.stringify(diagnostics, null, 2) + "\n", { mode: 0o600 });
  console.log("Base fork:", passed ? "passed" : "failed", "safe evidence in test-results/base-fork-evidence");
  if (!passed) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error("FORK_ORCHESTRATION_OR_EVIDENCE_FAILURE");
    process.exitCode = 1;
  });
}
