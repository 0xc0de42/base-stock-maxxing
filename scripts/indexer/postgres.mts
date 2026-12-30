import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { runDatabaseCommand, type ActivationError } from "../../packages/indexer/db/activation.js";
import { publishChainViews, type ChainPublication, type MigrationError } from "../../packages/indexer/db/migrate.js";

export type FixtureError =
  | ActivationError
  | { code: "DOCKER_FAILED"; operation: string }
  | { code: "INVALID_CONTAINER" | "INVALID_BINDING" | "POSTGRES_TIMEOUT" };

export interface PostgresFixture {
  readonly containerId: string;
  readonly urls: Readonly<Record<"ponder" | "migrator" | "fusion" | "chain_reader", string>>;
  publish(boundary: ChainPublication): Promise<Result<void, MigrationError>>;
  stop(): Promise<Result<void, FixtureError>>;
}

// Explicit local daemon. Do not inherit a staging context, database URL,
// credentials or Compose settings. Never pass passwords as command arguments.
function docker(
  operation: string,
  args: string[],
  input = "",
  env: Record<string, string> = {},
): Result<string, FixtureError> {
  const command = spawnSync("docker", ["--host=unix:///var/run/docker.sock", ...args], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, ...env },
    timeout: 30_000,
  });
  if (command.status !== 0) return err({ code: "DOCKER_FAILED", operation });
  return ok(command.stdout.trim());
}

const password = () => randomBytes(32).toString("hex");

async function initialize(
  containerId: string,
  adminPassword: string,
): Promise<Result<PostgresFixture["urls"], FixtureError>> {
  const port = docker("port", ["port", containerId, "5432/tcp"]);
  if (port.kind === "error") return port;
  if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(port.value)) return err({ code: "INVALID_BINDING" });

  // During initdb a temporary server accepts local socket connections only.
  // Wait for the final TCP listener before applying the bootstrap.
  const deadline = Date.now() + 30_000;
  while (
    docker("ready", ["exec", containerId, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"]).kind === "error"
  ) {
    if (Date.now() >= deadline) return err({ code: "POSTGRES_TIMEOUT" });
    await delay(150);
  }

  const credentials = {
    ponder: password(),
    migrator: password(),
    fusion: password(),
    chain_reader: password(),
  };
  const bootstrap = await runDatabaseCommand("bootstrap", {
    POSTGRES_URL: `postgresql://postgres:${adminPassword}@${port.value}/indexer_fixture`,
    PONDER_PASSWORD: credentials.ponder,
    FUSION_PASSWORD: credentials.fusion,
    MIGRATOR_PASSWORD: credentials.migrator,
    READER_PASSWORD: credentials.chain_reader,
  });
  if (bootstrap.kind === "error") return bootstrap;

  const url = (role: keyof typeof credentials) =>
    `postgresql://${role}:${credentials[role]}@${port.value}/indexer_fixture`;
  const urls = {
    ponder: url("ponder"),
    migrator: url("migrator"),
    fusion: url("fusion"),
    chain_reader: url("chain_reader"),
  };
  const migrated = await runDatabaseCommand("migrate", { MIGRATOR_DATABASE_URL: urls.migrator });
  return migrated.kind === "error" ? migrated : ok(urls);
}

export async function startPostgres({ sizeMb = 512 }: { sizeMb?: 512 | 1024 } = {}): Promise<
  Result<PostgresFixture, FixtureError>
> {
  const adminPassword = password();
  const started = docker(
    "run",
    [
      "run",
      "--detach",
      "--rm",
      "--pull=never",
      "--publish",
      "127.0.0.1::5432",
      "--tmpfs",
      `/var/lib/postgresql/data:rw,size=${sizeMb}m`,
      "--env",
      "POSTGRES_PASSWORD",
      "--env",
      "POSTGRES_DB=indexer_fixture",
      "postgres:16-bookworm",
    ],
    "",
    { POSTGRES_PASSWORD: adminPassword },
  );
  if (started.kind === "error") return started;
  const containerId = started.value;
  if (!/^[0-9a-f]{64}$/.test(containerId)) return err({ code: "INVALID_CONTAINER" });

  // The fallback is for test processes that exit before running their after hook.
  let stopped = false;
  function remove(): Result<void, FixtureError> {
    if (stopped) return ok(undefined);
    const removed = docker("remove", ["rm", "--force", containerId]);
    if (removed.kind === "error") return removed;
    stopped = true;
    process.off("exit", cleanup);
    return ok(undefined);
  }
  function cleanup() {
    const result = remove();
    if (result.kind === "error") console.error("Fixture cleanup failed", containerId, result.error);
  }
  process.once("exit", cleanup);

  const initialized = await initialize(containerId, adminPassword);
  if (initialized.kind === "error") {
    const removed = remove();
    return removed.kind === "error" ? removed : initialized;
  }
  const urls = initialized.value;
  return ok({
    containerId,
    urls,
    publish: (boundary) => publishChainViews(urls, boundary),
    stop: async () => remove(),
  });
}
