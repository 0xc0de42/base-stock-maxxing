import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { presetIntervals } from "./anvil-settings.cts";

const number = (min: number, max: number) =>
  z.string().regex(/^\d+$/).refine(value => Number(value) >= min && Number(value) <= max);
const positive = number(1, Number.MAX_SAFE_INTEGER);
const archive = z.url().refine(value => {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port));
});

// Docker Compose receives a closed set of inputs. Its include uses the dev
// role examples and never reads the operator's split deployment files.
const settings = z.object({
  ENV: z.literal("DEV"),
  BASE_FORK_UPSTREAM_RPC_URL: archive,
  DEMO_APP_PORT: number(1024, 65535).refine(value => ![8545, 8546, 18567].includes(Number(value))),
  FUSION_IDENTITY_ORIGIN: z.string(),
  DEMO_HISTORY: number(2, 1000),
  DEMO_CURATED: z.enum(["0", "1"]),
  DEMO_IMAGES: z.enum(["pump-fun", "none"]),
  DEMO_LIVE_COUNT: z.literal("0"),
  DEMO_LIVE_BUDGET: positive,
  DEMO_RPC_POST_WRITE_DELAY_MS: number(0, 10000),
  DEMO_RPC_READ_CONCURRENCY: number(1, 16),
  RPC_BATCH_STALL_MS: number(0, 120000),
  ANVIL_ORIGIN_ID: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  ANVIL_ACCOUNTS: number(20, Number.MAX_SAFE_INTEGER),
  ANVIL_TIMEOUT_MS: positive,
  ANVIL_RETRIES: number(0, Number.MAX_SAFE_INTEGER),
  ANVIL_RETRY_BACKOFF_MS: positive,
  ANVIL_STATE_INTERVAL_SECONDS: positive,
  ANVIL_POPULATION_STATE_INTERVAL_SECONDS: positive,
  ANVIL_PRUNE_HISTORY: positive,
  ANVIL_COMPUTE_UNITS_PER_SECOND: positive,
  FUSION_VALUATION_INTERVAL_MS: number(15000, 120000),
}).refine(env => env.FUSION_IDENTITY_ORIGIN === "http://127.0.0.1:" + env.DEMO_APP_PORT, {
  path: ["FUSION_IDENTITY_ORIGIN"],
});
const indexing = z.discriminatedUnion("CLANKER_INDEX_ENABLED", [
  z.object({ CLANKER_INDEX_ENABLED: z.literal("0") }),
  z.object({
    CLANKER_INDEX_ENABLED: z.literal("1"),
    CLANKER_BACKFILL_HOURS: number(1, 168),
    PONDER_BASE_RPC_URL: archive,
  }),
]);

export function presetSettings(env: NodeJS.ProcessEnv) {
  const intervals = presetIntervals.safeParse(env);
  if (!intervals.success)
    return err("Expected positive integer seconds for " + intervals.error.issues.map(issue => issue.path[0]).join(", "));
  const parsed = settings.and(indexing).safeParse(env);
  if (!parsed.success)
    return err("Invalid demo setting " + parsed.error.issues.map(issue => issue.path[0]).join(", "));
  const data = parsed.data;
  if (data.CLANKER_INDEX_ENABLED === "1" && data.PONDER_BASE_RPC_URL === data.BASE_FORK_UPSTREAM_RPC_URL)
    return err("Use a separate read-only PONDER_BASE_RPC_URL.");
  return ok(data);
}

const secret = z.string().regex(/^[a-f0-9]{64}$/);
const credentials = z.strictObject({
  DEMO_POSTGRES_PASSWORD: secret,
  DEMO_MIGRATOR_PASSWORD: secret,
  DEMO_PONDER_PASSWORD: secret,
  DEMO_READER_PASSWORD: secret,
  DEMO_FUSION_PASSWORD: secret,
  DEMO_SERVICE_TOKEN: secret,
}).refine(data => new Set(Object.values(data)).size === Object.keys(data).length);

export function projectCredentials(file: string, install: boolean):
  Result<z.output<typeof credentials>, "INVALID_DEMO_CREDENTIALS" | "DEMO_CREDENTIALS_IO"> {
  try {
    if (install && !existsSync(file)) {
      const contents = Object.keys(credentials.shape).map(key => key + "=" + randomBytes(32).toString("hex")).join("\n");
      writeFileSync(file, contents + "\n", { flag: "wx", flush: true, mode: 0o600 });
    }
    const info = lstatSync(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0) return err("INVALID_DEMO_CREDENTIALS");
    const parsed = credentials.safeParse(parseEnv(readFileSync(file, "utf8")));
    return parsed.success ? ok(parsed.data) : err("INVALID_DEMO_CREDENTIALS");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err("DEMO_CREDENTIALS_IO");
    throw cause;
  }
}

// A copied pre-indexer chain may be adopted explicitly on a separate
// project. A damaged PostgreSQL project must never look like an empty one.
export function projectState(project: string, volumes: string[], action: string):
  Result<"new" | "import" | "saved", "MISSING_DEMO_STATE" | "UNEXPECTED_DEMO_STATE"> {
  const saved = new Set(volumes);
  const has = (name: string) => saved.has(project + "_" + name);
  if (saved.size === 0) return action === "fresh" || action === "local" ? ok("new") : err("MISSING_DEMO_STATE");
  if (action === "import") {
    return has("chain") && has("identity") && saved.size === (has("cache") ? 3 : 2)
      ? ok("import") : err("UNEXPECTED_DEMO_STATE");
  }
  if (has("demo-state") || has("demo-metadata") || has("demo-catalog") || has("fork-cache"))
    return err("UNEXPECTED_DEMO_STATE");
  return ["chain", "operations", "identity", "postgres_data"].every(has) ? ok("saved") : err("MISSING_DEMO_STATE");
}
