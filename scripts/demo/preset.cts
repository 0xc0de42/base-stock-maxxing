import { spawnSync } from "node:child_process";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { integer } from "./settings.cts";

const action = process.argv[2] ?? "start";
const project = process.env.FUSION_PRESET_PROJECT ?? "fusion-demo-indexed";
if (!/^fusion-demo-indexed(?:-[a-z0-9-]+)?$/.test(project) ||
    !["start", "verify", "stop"].includes(action) || process.argv.length > 3) {
  console.error("Use demo:preset [start|verify|stop] and a fusion-demo-indexed project.");
  process.exit(1);
}
const appPort = integer(process.env.DEMO_APP_PORT ?? "3000", "DEMO_APP_PORT", 1024, 65535);
const rpcPort = integer(process.env.DEMO_RPC_PORT ?? "8545", "DEMO_RPC_PORT", 1024, 65535);
const origin = `http://127.0.0.1:${appPort}`;
const files = ["compose.yaml", "docker/demo-vault.compose.yaml", "docker/demo-base.compose.yaml",
  "docker/demo-indexed.compose.yaml", "docker/demo-preset.compose.yaml"];
function compose(...args: string[]) {
  const inspect = args[0] === "exec";
  const result = spawnSync("docker", ["compose", "-p", project, ...files.flatMap(file => ["-f", file]), ...args], {
    stdio: inspect ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8",
    env: { ...process.env, DEMO_APP_PORT: String(appPort), DEMO_RPC_PORT: String(rpcPort),
      DEMO_LIVE_COUNT: "0", DEMO_VAULT_MANIFEST: "/demo/indexed.json", FUSION_IDENTITY_ORIGIN: origin },
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout?.trim();
}

if (action === "stop") {
  compose("stop", "frontend", "backend");
  compose("stop", "anvil");
} else {
  const run = ["run", "--rm", "--no-deps", "-T"];
  if (action === "start") {
    prepareBaseAnvil();
    compose("build", "bootstrap");
    const up = ["up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "180"];
    compose(...up, "--no-recreate", "anvil");
    const fresh = compose("exec", "-T", "anvil", "node", "-e",
      'console.log(require("node:fs").existsSync("/demo/bootstrap.json") ? "existing" : "fresh")') === "fresh";
    compose(...run, "bootstrap");
    compose(...up, "backend", "frontend");
    compose(...run, "populate");
    if (fresh) {
      // Only the first, empty project starts without interval dumps. Persist
      // the complete journal and prove it can be restored before reporting ready.
      console.log("Checkpointing the new preset and verifying the saved fork.");
      compose("stop", "frontend", "backend");
      compose("stop", "anvil");
      compose(...up, "--no-recreate", "anvil");
      compose(...up, "backend", "frontend");
    }
  } else {
    compose(...run, "bootstrap", "node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify");
  }
  compose(...run, "populate", "node", "/app/scripts/demo/check.cts");
  console.log(`Preset ready at http://localhost:${appPort} (Anvil 31337 on 127.0.0.1:${rpcPort}).`);
}
