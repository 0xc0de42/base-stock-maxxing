"use strict";
import { spawn } from "node:child_process";
import path = require("node:path");
import { root, loadEnvironment } from "./environment.cts";
loadEnvironment();
const action = process.argv[2];
if (!["dev", "build", "start"].includes(action))
  throw new Error("Expected dev, build or start");
const frontend = path.join(root, "frontend");
const child = spawn(
  process.execPath,
  [
    path.join(frontend, "node_modules/next/dist/bin/next"),
    action,
    ...process.argv.slice(3),
  ],
  { cwd: frontend, env: process.env, stdio: "inherit" },
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => child.kill(signal));
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode =
    code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1);
});
