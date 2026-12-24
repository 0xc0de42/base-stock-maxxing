"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import path = require("node:path");
import { spawnSync } from "node:child_process";

const root = path.resolve(__dirname, "../../..");
// The indexed preset's file order; see scripts/demo/preset.cts.
const files = ["compose.yaml", "docker/demo-vault.compose.yaml", "docker/demo-base.compose.yaml",
  "docker/demo-indexed.compose.yaml", "docker/demo-preset.compose.yaml"];

/** One setting for each service that has it, rendered from the example settings so a developer's .env is never read. */
function rendered(setting: string, shell: Record<string, string> = {}): Record<string, unknown> {
  const result = spawnSync("docker", ["compose", "--env-file", ".env.example",
    ...files.flatMap(file => ["-f", file]), "config", "--format", "json"], {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_PROJECT_NAME: "fusion-demo-indexed-render",
      BASE_FORK_UPSTREAM_RPC_URL: "https://archive.invalid", DEMO_VAULT_MANIFEST: "/demo/indexed.json", ...shell },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const services: Record<string, { environment: Record<string, unknown> }> = JSON.parse(result.stdout).services;
  return Object.fromEntries(Object.entries(services)
    .map(([name, service]) => [name, service.environment[setting]] as const)
    .filter(([, value]) => value !== undefined && value !== null));
}

test("the indexed preset passes the shell's catalog start block to the backend only", () => {
  assert.deepEqual(rendered("CATALOG_INDEX_FROM_BLOCK", { CATALOG_INDEX_FROM_BLOCK: "66837943" }), { backend: "66837943" });
});

test("the indexed preset leaves the catalog start block unset when the shell does", () => {
  assert.deepEqual(rendered("CATALOG_INDEX_FROM_BLOCK"), {});
});

// The batch bot runs in `bootstrap` and compares this file with the deployment the app serves.
test("every indexed preset service reads the deployment that bootstrap writes", () => {
  const file = "/demo/indexed.json";
  assert.deepEqual(rendered("FUSION_DEPLOYMENT_FILE"), { backend: file, bootstrap: file, frontend: file, populate: file });
});
