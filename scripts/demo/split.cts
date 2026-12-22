import { spawnSync } from "node:child_process";
import { mkdirSync, rmdirSync } from "node:fs";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";

const project = "fusion-demo-indexed-split";
const lock = ".demo-local/split.lock";
function command(args: string[], capture = false) {
  const result = spawnSync("docker", args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    // ENV is the operator selector. APP_ENV is an internal split-runtime alias.
    env: { ...process.env, ENV: "DEV", APP_ENV: "dev" },
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) throw new Error("Docker operation failed");
  return result.stdout?.trim();
}
function compose(args: string[], capture = false) {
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
function run(action: string) {
  const job = ["run", "--rm", "--no-deps", "-T"];
  const runtime = [...job, "anvil", "node", "/app/scripts/demo/runtime.cts"];
  const start = ["up", "--no-build", "--no-deps", "-d", "--wait", "--wait-timeout", "300"];
  switch (action) {
    case "stop":
      compose(["stop", "frontend", "gateway", "backend"]);
      compose(["stop", "anvil"]);
      return;
    case "status":
      compose(["ps"]);
      return;
    case "populate":
      compose([...job, "populate"]);
      return;
    case "init":
    case "resume": {
      prepareBaseAnvil();
      if (compose(["ps", "-q"], true))
        throw new Error("Stop the split project before initialization or resume.");
      if (action === "init") {
        if (command(["volume", "ls", "-q", "--filter", "label=com.docker.compose.project=" + project], true))
          throw new Error("Existing split volumes. Inspect state before resume.");
        const pin = parseBasePin(JSON.parse(compose([...runtime, "select-fork"], true) ?? "null"));
        if (pin.kind === "error") throw new Error("Invalid upstream fork pin");
        compose([...runtime, "prepare-fork", "fresh", JSON.stringify(pin.value)]);
      } else compose([...runtime, "prepare-fork", "resume"]);
      compose([...start, "anvil"]);
      compose([...job, "bootstrap", "mkdir", "-p", "/var/lib/fusion/metadata"]);
      compose([
        ...job,
        "bootstrap",
        ...(action === "resume" ? ["node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify"] : []),
      ]);
      compose([...start, "backend"]);
      compose([...start, "gateway"]);
      compose([...start, "frontend"]);
      return;
    }
    default:
      throw new Error("Use init, resume, status, populate or stop.");
  }
}
if (process.env.ENV !== undefined && process.env.ENV !== "DEV") {
  console.error("The local split launcher requires ENV=DEV.");
  process.exitCode = 1;
} else try {
  mkdirSync(".demo-local", { recursive: true });
  mkdirSync(lock);
  try {
    run(process.argv[2] ?? "status");
  } finally {
    rmdirSync(lock);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Split operation failed.");
  process.exitCode = 1;
}
