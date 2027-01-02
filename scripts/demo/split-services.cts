import { randomBytes } from "node:crypto";

export const job = ["run", "--rm", "--no-deps", "-T"];
export const runtime = [...job, "anvil", "node", "/app/scripts/demo/runtime.cts"];
const start = (seconds = 900) => ["up", "--no-build", "--no-deps", "-d", "--wait", "--wait-timeout", String(seconds)];
export const stopServices = [
  ["stop", "frontend", "backend"],
  ["stop", "reader", "ponder"],
  ["stop", "anvil", "postgres"],
];

// Anvil can return a new instance ID after restoring the very same chain.
// All readers must agree on the new generation before the API opens.
export function nextGeneration() {
  const id = "g" + randomBytes(12).toString("hex");
  return { INDEX_GENERATION_ID: id, DATABASE_SCHEMA: "ponder_" + id };
}

export function databaseStartup(install: boolean) {
  return [
    [...start(), "postgres"],
    ...(install ? [[...job, "db-bootstrap"]] : []),
    [...job, "migrate"],
  ];
}

export function forkStartup(mode: "init" | "resume") {
  const verify = mode === "resume" ? ["node", "node_modules/.cache/fusion-demo/bootstrap.cjs", "--verify"] : [];
  return [
    [...start(), "--force-recreate", "anvil"],
    [...job, "bootstrap", ...verify],
    [...job, "provision"],
    [...start(1800), "--force-recreate", "ponder"],
    [...job, "publish"],
    [...start(), "--force-recreate", "reader"],
    [...start(), "--force-recreate", "backend"],
    [...start(), "--force-recreate", "frontend"],
  ];
}
