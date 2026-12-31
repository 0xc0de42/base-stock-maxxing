import { splitFrontend } from "../packages/fusion-read/src/splitConfig";
"use strict";
import { spawn } from "node:child_process";
import path = require("node:path");
import { root } from "./environment.cts";
const action = process.argv[2];
if (!["dev", "build", "start"].includes(action)) throw new Error("Expected dev, build or start");
const frontend = path.join(root, "frontend");
async function main() {
  const args = process.argv.slice(3);
  if (action !== "build") {
    const split = splitFrontend(process.env);
    // Staging runs only the build inside its verified image, never a development server.
    if (split.kind === "error" || (split.value.APP_ENV === "stage" && action !== "start") || args.length) {
      console.error("frontend.start.failed INVALID_SPLIT_CONFIG");
      process.exitCode = 1;
      return;
    }
    args.push("--hostname", split.value.APP_HOST, "--port", String(split.value.PORT));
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
