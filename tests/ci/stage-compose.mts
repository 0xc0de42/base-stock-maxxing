import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPLOY_SOURCES, deployComposeFiles } from "../../scripts/deploy/staging-host.mjs";
import type { JsonObject } from "../../scripts/deploy/staging-policy.mjs";

export interface StageRender {
  status: number | null;
  stderr: string;
  stdout: string;
}

/**
 * Renders the staging stack (`docker compose config --format json`) from a scratch copy, because the real
 * env files live only on the host. With `override`, the file set is exactly what releases and restarts
 * deploy, including `release.override.json`; without it, only the committed Compose files.
 */
export function renderStageCompose(
  environment: Record<string, string>,
  options: { anvilUpstream: string; override?: JsonObject },
): StageRender {
  return renderCompose("stage", environment, options.anvilUpstream, options.override);
}

export function renderCompose(
  profile: "dev" | "stage",
  environment: Record<string, string>,
  anvilUpstream: string,
  override?: JsonObject,
): StageRender {
  const root = mkdtempSync(join(tmpdir(), "fusion-split-compose-"));
  try {
    const deploy = join(root, "deploy");
    const sources = profile === "stage" ? DEPLOY_SOURCES : ["compose.yaml", "compose.dev.yaml"];
    const env = join(deploy, "env", profile);
    mkdirSync(env, { recursive: true });
    for (const file of sources) copyFileSync(join("deploy", file), join(deploy, file));
    for (const role of [
      "anvil",
      "backend",
      "frontend",
      "postgres",
      "db-bootstrap",
      "migrate",
      "publish",
      "reader",
      "ponder",
    ]) {
      const example = readFileSync(`deploy/env/${profile}/${role}.env.example`, "utf8");
      writeFileSync(
        join(env, role + ".env"),
        example
          .replace(/^BASE_FORK_UPSTREAM_RPC_URL=.*$/m, "BASE_FORK_UPSTREAM_RPC_URL=" + anvilUpstream)
          .replace(/^PONDER_BASE_RPC_URL=.*$/m, "PONDER_BASE_RPC_URL=https://ponder.invalid/read-only"),
      );
    }
    writeFileSync(
      join(root, "compose.env"),
      Object.entries(environment)
        .map(([key, value]) => key + "=" + value)
        .join("\n") + "\n",
    );
    const files =
      override === undefined
        ? sources.filter((file) => file.endsWith(".yaml")).map((file) => join(deploy, file))
        : deployComposeFiles(root);
    if (override !== undefined) writeFileSync(join(deploy, "release.override.json"), JSON.stringify(override) + "\n");
    const project = profile === "stage" ? "fusion-lightsail" : "fusion-demo-indexed-split";
    const result = spawnSync(
      "docker",
      [
        "compose",
        "--profile",
        "jobs",
        "--project-name",
        project,
        "--env-file",
        join(root, "compose.env"),
        ...files.flatMap((file) => ["-f", file]),
        "config",
        "--format",
        "json",
      ],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: profile }, encoding: "utf8" },
    );
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
