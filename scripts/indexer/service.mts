import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertNever, err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { bindingDirectory, privateQueue, readBinding, scope, type BindingError } from "./binding.mjs";
import { roleEnvironment } from "./role-env.cts";

const root = resolve(import.meta.dirname, "../..");
const roles = z.enum(["api", "reader", "ponder", "publish", "migrate", "bootstrap"]);
const listener = z.ipv4().refine((value) => /^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value));
const sql = "http://ponder:42069/sql";
type ServiceError = BindingError | { code: "INVALID_SERVICE_SETTINGS" | "SERVICE_SPAWN_FAILED" };
const invalid = err({ code: "INVALID_SERVICE_SETTINGS" } as const);
export interface Service {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function node(file: string, env: NodeJS.ProcessEnv, ...args: string[]): Service {
  return { command: process.execPath, args: [join(root, "backend/dist", file), ...args], cwd: root, env };
}

// Ponder shares Anvil's network namespace. Bind SQL only to the private
// interface selected by the Compose alias, never to the wallet interface.
async function sqlHost(value: string | undefined): Promise<Result<string, ServiceError>> {
  try {
    const ip = value === "ponder" ? (await lookup("ponder", { family: 4 })).address : value;
    const host = listener.safeParse(ip);
    return host.success ? ok(host.data) : invalid;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return invalid;
    throw cause;
  }
}

export async function prepareService(
  role: string,
  source: NodeJS.ProcessEnv,
  directory = bindingDirectory,
): Promise<Result<Service, ServiceError>> {
  const parsed = roles.safeParse(role);
  if (!parsed.success) return invalid;
  const selected = parsed.data;
  // No ambient NODE_OPTIONS (including the image's tsx registration), PG*
  // overrides, deployment paths or credentials for other services.
  function pick(...fields: string[]): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "HOME", "NODE_ENV", ...fields]) {
      const value = source[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }
  if (selected === "bootstrap") {
    const env = pick("POSTGRES_URL", "PONDER_PASSWORD", "FUSION_PASSWORD", "MIGRATOR_PASSWORD", "READER_PASSWORD");
    return ok(node("migrator.mjs", env, selected));
  }
  if (selected === "migrate") return ok(node("migrator.mjs", pick("MIGRATOR_DATABASE_URL"), selected));

  const expected = scope.safeParse(source);
  if (!expected.success) return invalid;
  const approved = await readBinding(directory, expected.data);
  if (approved.kind === "error") return approved;
  const { binding, manifestHash } = approved.value;
  const { manifest } = binding;
  const ids = { CHAIN_SCOPE_ID: binding.scopeId, INDEX_GENERATION_ID: binding.generationId };
  switch (selected) {
    case "api":
      return ok(
        node("server.cjs", {
          ...roleEnvironment("api", source),
          ...ids,
          EXPECTED_CHAIN_ID: expected.data.EXPECTED_CHAIN_ID,
          PONDER_SQL_URL: source.PONDER_SQL_URL ?? sql,
          FUSION_INSTANCE_ID: manifest.pin.instance,
          FUSION_RUNTIME: JSON.stringify(binding.runtime),
          FUSION_DEPLOYMENT_HASH: manifest.sources[0].anchorHash,
          FUSION_MANIFEST_HASH: manifestHash,
        }),
      );
    case "reader":
      if (source.CHAIN_READER_RPC_URL !== undefined && source.CHAIN_READER_RPC_URL !== privateQueue) return invalid;
      return ok(
        node("reader.mjs", {
          ...pick("DATABASE_URL", "FUSION_VALUATION_INTERVAL_MS"),
          ...ids,
          EXPECTED_CHAIN_ID: expected.data.EXPECTED_CHAIN_ID,
          CHAIN_READER_RPC_URL: privateQueue,
          CHAIN_READER_MANIFEST: JSON.stringify(manifest),
        }),
      );
    case "ponder": {
      if (source.PONDER_LOCAL_RPC_URL !== undefined && source.PONDER_LOCAL_RPC_URL !== privateQueue) return invalid;
      const host = await sqlHost(source.PONDER_HOST);
      if (host.kind === "error") return host;
      return ok({
        command: join(root, "node_modules/.bin/ponder"),
        args: ["start", "--hostname", host.value],
        cwd: join(root, "packages/indexer"),
        env: {
          ...pick("DATABASE_URL", "DATABASE_SCHEMA", "CLANKER_INDEX_ENABLED"),
          // The shared Compose window also configures the fork verifier.
          // A stock-only worker must receive neither it nor an archive key.
          ...(source.CLANKER_INDEX_ENABLED === "0" ? {} : pick("CLANKER_BACKFILL_HOURS", "PONDER_BASE_RPC_URL")),
          ...ids,
          PORT: "42069",
          PONDER_LOCAL_RPC_URL: privateQueue,
          PONDER_LOCAL_PIN: JSON.stringify(manifest.pin),
          PONDER_LOCAL_SOURCES: JSON.stringify(manifest.sources),
        },
      });
    }
    case "publish":
      return ok(
        node(
          "migrator.mjs",
          {
            ...pick("MIGRATOR_DATABASE_URL", "PONDER_DATABASE_URL", "DATABASE_SCHEMA"),
            ...ids,
            PONDER_SQL_URL: source.PONDER_SQL_URL ?? sql,
          },
          selected,
        ),
      );
    default:
      return assertNever(selected);
  }
}

async function run(service: Service): Promise<Result<number, ServiceError>> {
  const { command, args, cwd, env } = service;
  try {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    const drain = Number(env.CATALOG_SHUTDOWN_TIMEOUT_MS);
    const graceMs = Number.isInteger(drain) && drain > 0 && drain <= 120_000 ? drain + 1000 : 15_000;
    let forced: NodeJS.Timeout | undefined;
    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
      if (signal !== "SIGHUP" && !forced) forced = setTimeout(() => child.kill("SIGKILL"), graceMs);
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    try {
      return await new Promise<Result<number, ServiceError>>((resolve) => {
        child.once("error", () => resolve(err({ code: "SERVICE_SPAWN_FAILED" })));
        child.once("exit", (code) => resolve(ok(code ?? 1)));
      });
    } finally {
      clearTimeout(forced);
      for (const signal of signals) process.off(signal, forward);
    }
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "SERVICE_SPAWN_FAILED" });
    throw cause;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const service = await prepareService(process.argv.length === 3 ? process.argv[2] : "", process.env);
    const result = service.kind === "ok" ? await run(service.value) : service;
    if (result.kind === "error") {
      console.error(result.error.code);
      process.exitCode = 1;
    } else process.exitCode = result.value;
  } catch {
    console.error("UNEXPECTED_SERVICE_FAILURE");
    process.exitCode = 1;
  }
}
