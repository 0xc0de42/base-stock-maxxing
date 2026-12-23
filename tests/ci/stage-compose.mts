import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPLOY_SOURCES, deployComposeFiles } from "../../scripts/deploy/staging-host.mjs";
import type { JsonObject } from "../../scripts/deploy/staging-policy.mjs";

export interface StageRender { status: number | null; stderr: string; stdout: string }

/**
 * Renders the staging stack (`docker compose config --format json`) from a scratch copy, because the real
 * env files live only on the host. With `override`, the file set is exactly what releases and restarts
 * deploy, including `release.override.json`; without it, only the committed Compose files.
 */
export function renderStageCompose(environment: Record<string, string>, options: { anvilUpstream: string; override?: JsonObject }): StageRender {
  const root = mkdtempSync(join(tmpdir(), "fusion-stage-compose-"));
  try {
    const deploy = join(root, "deploy");
    mkdirSync(join(deploy, "env/stage"), { recursive: true });
    for (const file of DEPLOY_SOURCES) copyFileSync(join("deploy", file), join(deploy, file));
    for (const role of ["backend", "gateway"]) copyFileSync(`deploy/env/stage/${role}.env.example`, join(deploy, `env/stage/${role}.env`));
    writeFileSync(join(deploy, "env/stage/anvil.env"), readFileSync("deploy/env/stage/anvil.env.example", "utf8")
      .replace(/^BASE_FORK_UPSTREAM_RPC_URL=.*$/m, "BASE_FORK_UPSTREAM_RPC_URL=" + options.anvilUpstream));
    writeFileSync(join(root, "compose.env"), Object.entries(environment).map(([key, value]) => key + "=" + value).join("\n") + "\n");
    const files = options.override === undefined ? DEPLOY_SOURCES.filter(file => file.endsWith(".yaml")).map(file => join(deploy, file)) : deployComposeFiles(root);
    if (options.override !== undefined) writeFileSync(join(deploy, "release.override.json"), JSON.stringify(options.override) + "\n");
    const result = spawnSync("docker", ["compose", "--project-name", "fusion-lightsail", "--env-file", join(root, "compose.env"),
      ...files.flatMap(file => ["-f", file]), "config", "--format", "json"],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: "stage" }, encoding: "utf8" });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
