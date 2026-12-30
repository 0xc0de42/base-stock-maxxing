import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { err, ok } from "@fusion/catalog-contracts";
import { launchPreset, presetInput } from "./preset.cts";

// Keep foreground supervision and Ctrl+C checkpointing, with the same
// isolated network namespaces as the detached preset.
function freePort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function supervise(project: string) {
  const ended = Promise.withResolvers<boolean>();
  const stop = () => ended.resolve(true);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const watchers = ["postgres", "anvil", "ponder", "reader", "backend", "frontend"].map(service => {
    const watcher = spawn("docker", ["wait", project + "-" + service + "-1"], {
      stdio: "ignore", env: { HOME: process.env.HOME, PATH: process.env.PATH },
    });
    watcher.once("error", () => ended.resolve(false));
    watcher.once("exit", () => ended.resolve(false));
    return watcher;
  });
  try {
    return await ended.promise;
  } finally {
    for (const watcher of watchers) watcher.kill();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function main() {
  const action = process.argv[2] ?? "start";
  if (process.argv.length > 3 || (action !== "start" && action !== "verify"))
    return err("Usage: npm run demo:local -- [start|verify]");
  const input = presetInput();
  if (action === "verify") return launchPreset(input, "verify");
  for (const port of [Number(input.DEMO_APP_PORT), 8546]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !(await freePort(port)))
      return err("Invalid or occupied loopback port (EADDRINUSE) " + port);
  }
  const launched = launchPreset(input, "local");
  if (launched.kind === "error") return launched;
  console.log("Ctrl+C stops the demo and preserves the project volumes.");
  const interrupted = await supervise(input.FUSION_PRESET_PROJECT ?? "");
  const stopped = launchPreset(input, "stop");
  if (stopped.kind === "error") return stopped;
  return interrupted ? ok(undefined) : err("A demo service stopped unexpectedly.");
}

main().then(result => {
  if (result.kind === "error") {
    console.error(result.error);
    process.exitCode = 1;
  }
}).catch(error => {
  console.error(error instanceof Error ? error.message : "Unexpected local demo failure.");
  process.exitCode = 1;
});
