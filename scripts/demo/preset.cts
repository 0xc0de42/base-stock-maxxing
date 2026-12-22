import { presetIdentity } from "./checkpoint.cts";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { parseEnv } from "node:util";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { presetIntervals } from "./anvil-settings.cts";
import { forkMode, replayPin } from "./fork-lifecycle.cts";
import { integer } from "./settings.cts";

const action = process.argv[2] ?? "start";
const settings = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
const project = process.env.FUSION_PRESET_PROJECT ?? settings.FUSION_PRESET_PROJECT ?? "";
const checkpoint = process.argv[3];
const compared = process.argv.slice(3);
if (!project || !/^fusion-demo-indexed(?:-[a-z0-9-]+)?$/.test(project) ||
    !["start", "smoke", "restart", "resume", "snapshot", "restore", "verify", "stop", "batch", "batches", "curated-plan", "curated-add", "curated-verify"].includes(action) ||
    (action === "restore" ? process.argv.length !== 4 || !/^\d{13}$/.test(checkpoint)
      : action === "batches" ? ![0, 2].includes(compared.length) || compared.some(sha => !/^[0-9a-f]{7,40}$/.test(sha))
      : process.argv.length > 3)) {
  console.error("Use demo:preset [start|smoke|restart|resume|snapshot|restore <checkpoint>|verify|stop|batch|batches [<sha> <sha>]|curated-plan|curated-add|curated-verify] and a fusion-demo-indexed project.");
  process.exit(1);
}
const mode = forkMode(["resume", "snapshot", "restore", "batch", "batches"].includes(action) ? "resume" : process.env.FORK_MODE ?? settings.FORK_MODE);
if (mode.kind === "error" && action !== "stop" && action !== "verify" && !action.startsWith("curated-")) {
  console.error("FORK_MODE must be fresh or resume.");
  process.exit(1);
}
const appPort = integer(process.env.DEMO_APP_PORT ?? settings.DEMO_APP_PORT, "DEMO_APP_PORT", 1024, 65535);
const rpcPort = integer(process.env.DEMO_RPC_PORT ?? settings.DEMO_RPC_PORT, "DEMO_RPC_PORT", 1024, 65535);
const origin = `http://127.0.0.1:${appPort}`;
const input = {...settings,...process.env};
if (action !== "stop" && (input.RPC_URL !== "http://127.0.0.1:"+rpcPort || input.FRONTEND_URL !== origin ||
    input.PORT !== String(appPort) || !input.FUSION_IDENTITY_ORIGIN || input.DEMO_LIVE_COUNT !== "0")) {
  console.error("Set matching RPC_URL, FRONTEND_URL, PORT, FUSION_IDENTITY_ORIGIN and DEMO_LIVE_COUNT=0 for the indexed preset.");
  process.exit(1);
}
// Smoke uses the complete fresh lifecycle and a separate project namespace.
if (action === "smoke" && (!project.endsWith("-smoke") || input.FORK_MODE !== "fresh" ||
    input.DEMO_HISTORY !== "3" || input.DEMO_CURATED !== "0")) {
  console.error("Smoke requires a separate -smoke project, FORK_MODE=fresh, DEMO_HISTORY=3 and DEMO_CURATED=0.");
  process.exit(1);
}
const files = ["compose.yaml", "docker/demo-vault.compose.yaml", "docker/demo-base.compose.yaml",
  "docker/demo-indexed.compose.yaml", "docker/demo-preset.compose.yaml"];
function compose(...args: string[]) {
  return runCompose({}, args);
}
function runCompose(overrides: NodeJS.ProcessEnv, args: string[], configuration = files) {
  const capture = args.includes("select-fork");
  const result = spawnSync("docker", ["compose", "-p", project, ...configuration.flatMap(file => ["-f", file]), ...args], {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8",
    env: { ...process.env, ...overrides, DEMO_APP_PORT: String(appPort), DEMO_RPC_PORT: String(rpcPort),
      DEMO_VAULT_MANIFEST: "/demo/indexed.json" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Compose " + args[0] + " failed.");
  return result.stdout?.trim();
}

function stop() {
  compose("stop", "frontend", "backend");
  compose("stop", "anvil");
}

function runPreset() {
  if (action === "stop") return stop();
  const run = ["run", "--rm", "--no-deps", "-T"];
  // Run the checked-out collection tooling even when the saved app predates
  // the collection. The app capability check must pass before any writes.
  const curatedBundle = () => {
    const bundle = resolve(lock, "curated.cjs");
    buildSync({ entryPoints: ["scripts/demo/curated/runner.ts"], platform: "node",
      bundle: true, external: ["ethers", "zod"], outfile: bundle });
    return bundle;
  };
  const curated = (command: string) => {
    compose(...run, "-v", curatedBundle() + ":/app/frontend/curated.cjs:ro", "populate", "node", "curated.cjs", command);
  };
  const check = () => compose(...run, "populate", "node", "/app/scripts/demo/check.cts");
  if (action === "batches") {
    // Read-only: list or compare the batch manifests under /demo/batches.
    const bundle = resolve(lock, "batches.cjs");
    buildSync({ entryPoints: ["scripts/demo/batch/report.ts"], platform: "node",
      bundle: true, external: ["ethers", "zod"], outfile: bundle });
    compose(...run, "-v", bundle + ":/app/frontend/batches.cjs:ro", "populate", "node", "batches.cjs", ...compared);
    return;
  }
  if (action.startsWith("curated-")) {
    if (action !== "curated-plan") check();
    curated(action.slice("curated-".length));
    return;
  }
  if (action === "verify") {
    compose(...run, "bootstrap", "node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify");
  } else if (action === "batch") {
    appendBatch(run, curatedBundle, check);
  } else {
    const fresh = mode.kind === "ok" && mode.value === "fresh";
    const intervals = presetIntervals.safeParse(input);
    if (!intervals.success) {
      console.error("Expected positive integer seconds for " + intervals.error.issues.map(issue => issue.path[0]).join(", "));
      process.exitCode = 1;
      return;
    }
    const selected = process.env.DEMO_CURATED ?? settings.DEMO_CURATED;
    if (fresh && selected !== "0" && selected !== "1") throw new Error("DEMO_CURATED must be 0 or 1.");
    const expand = fresh && selected === "1";
    const file = process.env.FUSION_REPLAY_FORK_FILE;
    const parsed = replayPin(fresh && file !== undefined ? readFileSync(file, "utf8") : undefined);
    if (parsed.kind === "error") throw new Error("Invalid archived fork.json.");
    const replay = parsed.value;
    prepareBaseAnvil();
    const profile = presetIdentity(input);
    if (profile.kind === "error") throw new Error(profile.error);
    compose("build", "bootstrap");
    const runtime = [...run, "anvil", "node", "/app/scripts/demo/runtime.cts"];
    const prepare: string[] = [];
    if (fresh) {
      // Do not interrupt the existing stack if the upstream is unavailable.
      const select = [...runtime, "select-fork"];
      if (replay.kind === "some") select.push(JSON.stringify(replay.value));
      const pin = parseBasePin(JSON.parse(compose(...select) ?? "null"));
      if (pin.kind === "error") throw new Error("Invalid finalized Base snapshot.");
      if (replay.kind === "some" && (pin.value.blockNumber !== replay.value.blockNumber ||
          pin.value.blockHash !== replay.value.blockHash)) throw new Error("Replay pin mismatch.");
      prepare.push("fresh", JSON.stringify(pin.value));
    } else if (action === "snapshot") {
      check();
      curated("optional");
      prepare.push("snapshot");
    } else if (action === "restore") prepare.push("restore", checkpoint);
    else prepare.push("resume");
    if (action === "restore") compose(...runtime, "prepare-fork", "check-restore", profile.value, checkpoint);
    stop();
    compose(...runtime, "prepare-fork", prepare[0], profile.value, ...prepare.slice(1));
    const up = ["up", "-d", "--no-build", "--no-deps", "--wait"];
    function startAnvil(seconds: number) {
      console.log(`Starting Anvil with a ${seconds}s state save interval.`);
      runCompose({ ANVIL_STATE_INTERVAL_SECONDS: String(seconds) },
        [...up, "--wait-timeout", "720", "--force-recreate", "anvil"]);
    }
    const serving = intervals.data.ANVIL_STATE_INTERVAL_SECONDS;
    startAnvil(fresh ? intervals.data.ANVIL_POPULATION_STATE_INTERVAL_SECONDS : serving);
    compose(...run, "bootstrap");
    const services = [...up, "--wait-timeout", "180", "--force-recreate", "backend", "frontend"];
    const fast = fresh && action !== "smoke";
    const populate = action !== "snapshot" && action !== "restore";
    // Registration needs the live index. Once routes are proven, suspend the
    // scanner during the write-heavy stages and restore it on the serving boot.
    if (!fast || expand) compose(...services);
    if (expand) curated("init");
    if (populate && (expand || !fresh)) curated("preflight");
    if (fast) {
      const populationFiles = files.filter(file => file !== "docker/demo-indexed.compose.yaml");
      runCompose({ CLANKER_INDEX_ENABLED: "0", FUSION_LOCAL_ROUTE_REGISTRATION: "0" }, services, populationFiles);
    }
    const workflow = action === "smoke" ? "populate" : "seed";
    if (populate) compose(...run, "populate", "node", "/app/scripts/demo/runtime.cts", workflow);
    if (expand) {
      check();
      curated("seed");
    } else if (fresh && action !== "smoke") check();
    if (fresh) {
      console.log("Checkpointing the new preset and verifying the saved fork.");
      stop();
      if (action !== "smoke") compose(...runtime, "prepare-fork", "snapshot", profile.value);
      // Compose restart retains the old environment. Replace Anvil and its
      // network namespace dependents while preserving the named volumes.
      startAnvil(serving);
      compose(...services);
    }
  }
  check();
  curated("optional");
  console.log(`Preset ready at http://localhost:${appPort} (Anvil 31337 on 127.0.0.1:${rpcPort}).`);
}

/** Append a release-tagged batch to the running fork. No reset, no Anvil restart. */
function appendBatch(run: string[], bundle: () => string, check: () => void) {
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (status.status !== 0 || status.stdout.trim() !== "" || head.status !== 0 || !/^[0-9a-f]{40}\n$/.test(head.stdout))
    throw new Error("A batch is tagged with the checked-out commit. Commit or stash local changes first.");
  for (const key of ["DEMO_RPC_READ_CONCURRENCY", "RPC_BATCH_STALL_MS"] as const)
    if (!/^\d+$/.test(input[key] ?? "")) throw new Error("Set " + key + " for the batch runners.");
  // Verify the serving fork, deployment and existing cohorts before any batch write.
  check();
  compose("build", "bootstrap");
  compose(...run, "-v", bundle() + ":/app/frontend/curated.cjs:ro",
    "-e", "DEMO_CURATED_BUNDLE=/app/frontend/curated.cjs",
    "-e", "DEMO_RPC_READ_CONCURRENCY=" + input.DEMO_RPC_READ_CONCURRENCY,
    "-e", "RPC_BATCH_STALL_MS=" + input.RPC_BATCH_STALL_MS,
    "bootstrap", "node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--batch", head.stdout.trim());
}

// Concurrent preset runs must never rotate a volume underneath bootstrap.
mkdirSync(".demo-local", { recursive: true });
const lock = ".demo-local/" + project + ".lock";
try {
  mkdirSync(lock);
} catch {
  console.error("Cannot lock " + lock + ". Check for another preset command before removing a stale lock.");
  process.exit(1);
}
try { runPreset(); }
catch (error) {
  console.error(error instanceof Error ? error.message : "Unexpected preset failure.");
  process.exitCode = 1;
} finally {
  for (const bundle of ["curated.cjs", "batches.cjs"]) rmSync(resolve(lock, bundle), { force: true });
  rmdirSync(lock);
}
