import { splitFrontend } from "../packages/fusion-read/src/splitConfig";
"use strict";
import { spawn } from "node:child_process";
import path = require("node:path");
import { root, loadEnvironment } from "./environment.cts";
import { preflight } from "../backend/src/startup";
if (process.argv[2] !== "build" && process.env.APP_ENV === undefined) loadEnvironment();
const action = process.argv[2];
if (!["dev", "build", "start"].includes(action)) throw new Error("Expected dev, build or start");
const frontend = path.join(root, "frontend");
async function main() {
  const args = process.argv.slice(3);
  if (action !== "build" && process.env.APP_ENV !== undefined) {
    const split = splitFrontend(process.env);
    if (split.kind === "error" || split.value.APP_ENV === "stage" || args.length) {
      console.error("frontend.start.failed INVALID_SPLIT_CONFIG");
      process.exitCode = 1;
      return;
    }
    args.push("--hostname", split.value.APP_HOST, "--port", String(split.value.PORT));
  } else if (action !== "build") {
    const checked = await preflight("frontend", process.env);
    if (checked.kind === "error" && typeof checked.error !== "string") throw checked.error.cause;
    if (checked.kind === "error" || !("PORT" in checked.value)) {
      console.error("frontend.start.failed", checked.kind === "error" ? checked.error : "INVALID_ROLE");
      process.exitCode = 1;
      return;
    }
    if (args.some((arg) => /^(-p|-H|--port|--hostname)/.test(arg))) {
      console.error("Use APP_HOST and PORT for bind settings.");
      process.exitCode = 1;
      return;
    }
    process.env.FUSION_PREFLIGHT_COMPLETE = "1";
    args.push("--hostname", checked.value.APP_HOST, "--port", String(checked.value.PORT));
  }
  const child = spawn(
    process.execPath,
    [path.join(frontend, "node_modules/next/dist/bin/next"), action, ...args],
    { cwd: frontend, env: process.env, stdio: "inherit" },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1);
  });
}
void main().catch(() => {
  console.error("frontend.start.failed");
  process.exitCode = 1;
});
