"use strict";
// Host entrypoint: the same runtime, bootstrap, population and verification as Compose.
import fs = require("node:fs");
import path = require("node:path");
import { spawn } from "node:child_process";
import { ChildProcess } from "child_process";
const repo = path.resolve(__dirname, "../.."),
  frontend = path.join(repo, "frontend");
if (fs.existsSync(path.join(repo, ".env")))
  process.loadEnvFile(path.join(repo, ".env"));
const action = process.argv[2] || "start";
if (!["start", "verify"].includes(action)) throw new Error("Usage: npm run demo:local -- [start|verify]");
function required(name:string) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error("Missing "+name);
  return value;
}
const state = required("DEMO_STATE_DIR");
const appPort = required("DEMO_APP_PORT"), rpcPort = required("DEMO_RPC_PORT"), catalogPort = required("CATALOG_PORT");
if (required("RPC_URL") !== "http://127.0.0.1:"+rpcPort || required("PORT") !== appPort ||
    required("FRONTEND_URL") !== "http://127.0.0.1:"+appPort || !path.isAbsolute(state))
  throw new Error("Inconsistent demo settings");
const {BASE_FORK_UPSTREAM_RPC_URL, ...application} = process.env;
if(!BASE_FORK_UPSTREAM_RPC_URL) throw new Error("Missing BASE_FORK_UPSTREAM_RPC_URL");
type Service = ChildProcess & { done: Promise<void> };
const children = new Set<Service>();
let stopping = false;
function launch(args: readonly string[], command = process.execPath) {
  if (stopping) throw new Error("Demo startup was stopped.");
  const child = spawn(command, args, {
    cwd: frontend,
    env: args[1] === "anvil" ? process.env : application,
    stdio: "inherit",
  }) as Service;
  children.add(child);
  child.done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      children.delete(child);
      code === 0 || stopping
        ? resolve()
        : reject(
            new Error(`${path.basename(args[0])} exited (${code ?? signal})`),
          );
    });
  });
  child.done.catch(() => {});
  return child;
}
const run = async (args: string[]) => launch(args).done;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Stop writers first, then the frontend, then let Anvil checkpoint.
  for (const child of [...children].reverse()) {
    child.kill("SIGTERM");
    await child.done.catch(() => {});
  }
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
async function healthy(kind: string, service: ChildProcess) {
  for (let i = 0; i < 180; i++) {
    if (stopping || service.exitCode !== null)
      throw new Error(`${kind} stopped before becoming healthy`);
    const child = spawn(
      process.execPath,
      [path.join(repo, "scripts/demo/runtime.cts"), `health-${kind}`],
      { cwd: frontend, env: application, stdio: "ignore" },
    );
    const code = await new Promise((resolve) => {
      child.on("exit", resolve);
      child.on("error", () => resolve(1));
    });
    if (code === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${kind} did not become healthy`);
}
async function bundle() {
  for (const [source, name] of [
    ["../scripts/demo/populate-demo.ts", "bot"],
    ["../scripts/demo/bootstrap.ts", "bootstrap"],
  ])
    await require("esbuild").build({
      absWorkingDir: frontend,
      entryPoints: [source],
      bundle: true,
      platform: "node",
      packages: "external",
      outfile: `node_modules/.cache/fusion-demo/${name}.cjs`,
    });
}
async function verify() {
  await run(["node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify"]);
  await run([path.join(repo, "scripts/demo/check.cts")]);
}
async function main() {

  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(required("FUSION_IDENTITY_DIRECTORY"), {recursive:true});
  await bundle();
  if (action === "verify") return verify();
  // Reject occupied ports rather than accidentally attaching to another demo.
  for (const port of [rpcPort, appPort, catalogPort])
    await new Promise((resolve, reject) => {
      const server = require("node:net").createServer();
      server.once("error", reject);
      server.listen(Number(port), "127.0.0.1", () => server.close(resolve));
    });
  await launch(
    ["--prefix", path.join(repo, "contracts"), "run", "compile"],
    "npm",
  ).done;
  await run(["node_modules/next/dist/bin/next", "build"]);
  const anvil = launch([path.join(repo, "scripts/demo/runtime.cts"), "anvil"]);
  await healthy("anvil", anvil);
  await run(["node_modules/.cache/fusion-demo/bootstrap.cjs"]);
  const backend = launch([path.join(repo, "backend/src/main.ts")]);
  await healthy("backend", backend);
  const app = launch([path.join(repo,"scripts/frontend.cts"),"start"]);
  await healthy("frontend", app);
  await run([path.join(repo, "scripts/demo/runtime.cts"), "populate"]);
  await verify();
  console.log(
    `Demo population complete. App: http://127.0.0.1:${appPort}. Reports: ${state}. Ctrl+C stops and preserves state.`,
  );
  await Promise.race([anvil.done, backend.done, app.done]);
}
main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(stop);
