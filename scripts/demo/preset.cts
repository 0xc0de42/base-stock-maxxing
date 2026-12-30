import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { buildSync } from "esbuild";
import { err, ok } from "@fusion/catalog-contracts";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { presetIdentity } from "./checkpoint.cts";
import { forkMode } from "./fork-lifecycle.cts";
import { presetSettings, projectCredentials, projectState } from "./preset-settings.cts";
import { check, startPreset, steps, type Compose, type Outcome } from "./preset-start.cts";
import { job, stopServices } from "./split-services.cts";

const actions = ["start", "local", "smoke", "restart", "resume", "import", "snapshot", "restore", "verify", "stop",
  "status", "logs", "recover-lock", "reset", "batch", "batches", "curated-plan", "curated-add", "curated-verify"];
const host = { HOME: process.env.HOME, PATH: process.env.PATH };
export function presetInput() {
  const file = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
  return { ...file, ...process.env };
}

function docker(args: string[], env: NodeJS.ProcessEnv, capture = false): Outcome<string> {
  const result = spawnSync("docker", args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8", env: { ...host, ...env },
  });
  if (result.error || result.status !== 0) return err("Docker failed during " + args[0] + ".");
  return ok(capture ? result.stdout.trim() : "");
}

function runPreset(project: string, lock: string, input: NodeJS.ProcessEnv, action: string, compared: string[]): Outcome {
  // A provider outage or missing credentials must never prevent graceful
  // shutdown. Stop by project name using only non-secret rendering defaults.
  if (action === "stop") return steps(args =>
    docker(["compose", "--env-file", ".env.example", "-p", project, "-f", "compose.yaml", ...args], {}), stopServices);
  const selected = presetSettings(input);
  if (selected.kind === "error") return selected;
  const settings = selected.value;
  const mode = forkMode(["start", "restart", "smoke"].includes(action) ? input.FORK_MODE : "resume");
  if (mode.kind === "error") return err("FORK_MODE must be fresh or resume.");
  if (action === "smoke" && (!project.endsWith("-smoke") || mode.value !== "fresh" ||
      settings.DEMO_HISTORY !== "3" || settings.DEMO_CURATED !== "0"))
    return err("Smoke requires a separate -smoke project, FORK_MODE=fresh, DEMO_HISTORY=3 and DEMO_CURATED=0.");

  const volumes = docker(["volume", "ls", "-q", "--filter", "name=^" + project + "_"], {}, true);
  if (volumes.kind === "error") return volumes;
  const state = projectState(project, volumes.value.split("\n").filter(Boolean),
    action === "import" || action === "local" ? action : mode.value);
  if (state.kind === "error") return err(state.error + ". Inspect the matching demo volumes before continuing.");
  const fresh = mode.value === "fresh" || state.value === "new";
  const install = state.value !== "saved";
  const env: NodeJS.ProcessEnv = { ...settings, COMPOSE_PROJECT_NAME: project, SPLIT_IMAGE: project + ":local" };
  const compose: Compose = (args, capture = false, overrides) =>
    docker(["compose", "--env-file", "/dev/null", "-p", project, "-f", "compose.yaml", ...args], { ...env, ...overrides }, capture);

  if (action === "recover-lock")
    return steps(compose, [[...job, "populate", "flock", "-n", "/demo/population", "rm", "-f", "/demo/population/runner.lock"]]);
  if (action === "reset")
    return steps(compose, [...stopServices, ["--profile", "jobs", "down", "--volumes"]]);

  // Run the checked-out collection tooling even when the saved app predates
  // the collection. The app capability check must pass before any writes.
  const bundle = (source: "curated" | "batches") => {
    const output = resolve(lock, source + ".cjs");
    buildSync({ entryPoints: [source === "curated" ? "scripts/demo/curated/runner.ts" : "scripts/demo/batch/report.ts"],
      platform: "node", bundle: true, external: ["ethers", "zod"], outfile: output });
    return output + ":/app/frontend/" + source + ".cjs:ro";
  };
  const curated = (command: string) => [...job, "-v", bundle("curated"), "populate", "node", "curated.cjs", command];
  const build = ["build", "bootstrap"];
  if (action === "batches")
    return steps(compose, [[...job, "-v", bundle("batches"), "populate", "node", "batches.cjs", ...compared]]);
  if (action.startsWith("curated-"))
    return steps(compose, [...(action === "curated-plan" ? [] : [check]), curated(action.slice("curated-".length))]);
  if (action === "batch") {
    const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", env: host });
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: host });
    if (status.status !== 0 || status.stdout.trim() !== "" || head.status !== 0 || !/^[0-9a-f]{40}\n$/.test(head.stdout))
      return err("A batch is tagged with the checked-out commit. Commit or stash local changes first.");
    return steps(compose, [check, build, [...job, "-v", bundle("curated"),
      "-e", "DEMO_CURATED_BUNDLE=/app/frontend/curated.cjs",
      "bootstrap", "node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--batch", head.stdout.trim()]]);
  }
  if (action === "verify")
    return steps(compose, [[...job, "bootstrap", "node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify"],
      check, curated("optional")]);

  if (install || action === "local") {
    const running = compose(["ps", "-q"], true);
    if (running.kind === "error") return running;
    if (running.value) return err("Stop the active project before local startup or installation.");
  }
  const file = ".demo-local/" + project + ".env";
  const credentials = projectCredentials(file, install);
  if (credentials.kind === "error") return err(credentials.error + ". Restore the matching private " + file + ".");
  Object.assign(env, credentials.value);
  prepareBaseAnvil();
  const profile = presetIdentity(settings);
  if (profile.kind === "error") return profile;
  const built = compose(build);
  if (built.kind === "error") return built;

  const replay = process.env.FUSION_REPLAY_FORK_FILE;
  const verified = startPreset(compose, {
    profile: profile.value,
    state: state.value,
    operation: fresh ? {
      kind: "fresh",
      replay: replay === undefined ? undefined : readFileSync(replay, "utf8"),
      workflow: action === "smoke" ? "smoke" : settings.DEMO_CURATED === "1" ? "curated" : "originals",
    } : action === "restore" ? { kind: "restore", checkpoint: compared[0] }
      : { kind: action === "snapshot" || action === "import" ? action : "resume" },
    servingInterval: settings.ANVIL_STATE_INTERVAL_SECONDS,
    populationInterval: settings.ANVIL_POPULATION_STATE_INTERVAL_SECONDS,
  });
  if (verified.kind === "error") return verified;
  console.log("Preset ready at " + settings.FUSION_IDENTITY_ORIGIN + " (wallet chain 31337 on 127.0.0.1:8546).");
  return ok(undefined);
}

export function launchPreset(input: NodeJS.ProcessEnv, action: string, compared: string[] = []): Outcome {
  const project = input.FUSION_PRESET_PROJECT ?? "";
  if (!/^fusion-demo-indexed(?:-[a-z0-9-]+)?$/.test(project) || project === "fusion-demo-indexed-split" ||
      !actions.includes(action) ||
      (action === "restore" ? compared.length !== 1 || !/^\d{13}$/.test(compared[0])
        : action === "batches" ? ![0, 2].includes(compared.length) || compared.some(sha => !/^[0-9a-f]{7,40}$/.test(sha))
        : compared.length > 0))
    return err("Use demo:preset [" + actions.join("|") + "] and a separate fusion-demo-indexed project.");

  if (action === "logs" || action === "status") {
    const args = action === "logs" ? ["logs", "-f", "--tail=80"] : ["ps", "-a"];
    const result = docker(["compose", "--env-file", ".env.example", "-p", project, "-f", "compose.yaml", ...args], {});
    return result.kind === "error" ? result : ok(undefined);
  }
  // Concurrent commands must never rotate a volume underneath bootstrap.
  mkdirSync(".demo-local", { recursive: true });
  const lock = ".demo-local/" + project + ".lock";
  try {
    mkdirSync(lock);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause)
      return err("Cannot lock " + lock + ". Check for another preset command before removing a stale lock.");
    throw cause;
  }
  try {
    return runPreset(project, lock, input, action, compared);
  } finally {
    for (const bundle of ["curated.cjs", "batches.cjs"]) rmSync(resolve(lock, bundle), { force: true });
    rmdirSync(lock);
  }
}

if (require.main === module) {
  try {
    const result = launchPreset(presetInput(), process.argv[2] ?? "start", process.argv.slice(3));
    if (result.kind === "error") {
      console.error(result.error);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unexpected preset failure.");
    process.exitCode = 1;
  }
}
