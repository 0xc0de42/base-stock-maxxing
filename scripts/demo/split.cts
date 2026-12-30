import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmdirSync } from "node:fs";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";
import base from "../../contracts/config/base-fork.json";

const project = "fusion-demo-indexed-split";
const lock = ".demo-local/split.lock";
const profile = createHash("sha256").update(project).update(JSON.stringify(base)).digest("hex");
const failures = {
  DOCKER_FAILED: "Docker operation failed.",
  INVALID_ACTION: "Use init, resume, status, populate or stop.",
  ACTIVE_PROJECT: "Stop the split project before initialization or resume.",
  EXISTING_VOLUMES: "Existing split volumes. Inspect state before resume.",
  MISSING_CHECKPOINT:
    "Missing split checkpoint. Restore the matching chain, operations, identity and PostgreSQL volumes.",
  INVALID_PIN: "Invalid upstream fork pin.",
  ANVIL_UNAVAILABLE: "Could not install or verify Base Anvil.",
};
type Operation<T> = Result<T, keyof typeof failures>;

// Restarting a saved chain can change its Anvil instance. Never serve the
// previous instance's observations or Ponder tables as current evidence.
const generation = process.argv[2] === "resume" ? "g" + randomBytes(12).toString("hex") : undefined;
function command(args: string[], capture = false): Operation<string> {
  const result = spawnSync("docker", args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      ENV: "DEV",
      APP_ENV: "dev",
      ...(process.env.SPLIT_IMAGE && { SPLIT_IMAGE: process.env.SPLIT_IMAGE }),
      ...(generation && { INDEX_GENERATION_ID: generation, DATABASE_SCHEMA: "ponder_" + generation }),
    },
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) return err("DOCKER_FAILED");
  return ok(capture ? result.stdout.trim() : "");
}

function compose(args: string[], capture = false): Operation<string> {
  return command(
    [
      "compose",
      "-p",
      project,
      "--env-file",
      "deploy/env/dev/compose.env",
      "-f",
      "deploy/compose.yaml",
      "-f",
      "deploy/compose.dev.yaml",
      ...args,
    ],
    capture,
  );
}

function steps(...commands: string[][]): Operation<void> {
  for (const args of commands) {
    const result = compose(args);
    if (result.kind === "error") return result;
  }
  return ok(undefined);
}

function checkState(mode: "init" | "resume"): Operation<void> {
  const running = compose(["ps", "-q"], true);
  if (running.kind === "error") return running;
  if (running.value) return err("ACTIVE_PROJECT");
  const volumes = command(["volume", "ls", "-q", "--filter", "label=com.docker.compose.project=" + project], true);
  if (volumes.kind === "error") return volumes;
  if (mode === "init") return volumes.value ? err("EXISTING_VOLUMES") : ok(undefined);
  const saved = new Set(volumes.value.split("\n"));
  for (const name of ["chain", "postgres_data", "operations", "identity"]) {
    if (!saved.has(project + "_" + name)) return err("MISSING_CHECKPOINT");
  }
  return ok(undefined);
}

const job = ["run", "--rm", "--no-deps", "-T"];
const runtime = [...job, "anvil", "node", "/app/scripts/demo/runtime.cts"];
const start = ["up", "--no-build", "--no-deps", "-d", "--wait", "--wait-timeout", "900"];

function prepare(mode: "init" | "resume"): Operation<void> {
  const state = checkState(mode);
  if (state.kind === "error") return state;
  try {
    prepareBaseAnvil();
  } catch (cause) {
    if (cause instanceof Error && !(cause instanceof TypeError || cause instanceof ReferenceError))
      return err("ANVIL_UNAVAILABLE");
    throw cause;
  }
  const permissions = steps([...job, "permissions"]);
  if (permissions.kind === "error") return permissions;
  if (mode === "resume") return steps([...runtime, "prepare-fork", "resume", profile]);
  const selected = compose([...runtime, "select-fork"], true);
  if (selected.kind === "error") return selected;
  let raw: unknown;
  try {
    raw = JSON.parse(selected.value);
  } catch (cause) {
    if (cause instanceof SyntaxError) return err("INVALID_PIN");
    throw cause;
  }
  const pin = parseBasePin(raw);
  if (pin.kind === "error") return err("INVALID_PIN");
  return steps([...runtime, "prepare-fork", "fresh", profile, JSON.stringify(pin.value)]);
}

function run(action: string): Operation<void> {
  switch (action) {
    case "stop":
      return steps(["stop", "frontend", "backend"], ["stop", "reader", "ponder"], ["stop", "anvil", "postgres"]);
    case "status":
      return steps(["ps"]);
    case "populate":
      return steps([...job, "populate"]);
    case "init":
    case "resume": {
      const prepared = prepare(action);
      if (prepared.kind === "error") return prepared;
      const verify = action === "resume" ? ["node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify"] : [];
      return steps(
        [...start, "postgres"],
        ...(action === "init" ? [[...job, "db-bootstrap"]] : []),
        [...job, "migrate"],
        [...start, "anvil"],
        [...job, "bootstrap", ...verify],
        [...job, "provision"],
        [...start, "ponder", "reader"],
        [...job, "publish"],
        [...start, "backend"],
        [...start, "frontend"],
      );
    }
    default:
      return err("INVALID_ACTION");
  }
}

if (process.env.ENV !== undefined && process.env.ENV !== "DEV") {
  console.error("The local split launcher requires ENV=DEV.");
  process.exitCode = 1;
} else {
  try {
    mkdirSync(".demo-local", { recursive: true });
    mkdirSync(lock);
    try {
      const result = run(process.argv[2] ?? "status");
      if (result.kind === "error") {
        console.error(result.error, failures[result.error]);
        process.exitCode = 1;
      }
    } finally {
      rmdirSync(lock);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Split operation failed.");
    process.exitCode = 1;
  }
}
