import { readFile } from "node:fs/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { and, createClient, eq } from "@ponder/client";
import { numeric, pgTable, text } from "drizzle-orm/pg-core";
import { Client, escapeLiteral } from "pg";
import { z } from "zod";
import { indexId, indexSchema } from "../settings.js";
import { migrateConsumer, publishChainViews, type MigrationError } from "./migrate.js";

const login = (role: string) =>
  z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.href === value &&
      ["postgresql:", "postgres:"].includes(url.protocol) &&
      url.username === role &&
      !!url.password &&
      (url.hostname === "127.0.0.1" || url.hostname === "postgres") &&
      /^\/[a-zA-Z0-9_-]+$/.test(url.pathname) &&
      !/[?#]/.test(value)
    );
  });

const common = z.strictObject({
  NODE_VERSION: z.string().optional(),
  NODE_ENV: z.string().optional(),
  YARN_VERSION: z.string().optional(),
  HOSTNAME: z.string().optional(),
  HOME: z.string().optional(),
  PATH: z.string().optional(),
});
const secret = z.string().regex(/^[a-f0-9]{64}$/);
const bootstrap = common.extend({
  POSTGRES_URL: login("postgres"),
  PONDER_PASSWORD: secret,
  FUSION_PASSWORD: secret,
  MIGRATOR_PASSWORD: secret,
  READER_PASSWORD: secret,
});
const migration = common.extend({ MIGRATOR_DATABASE_URL: login("migrator") });
const activation = migration.extend({
  PONDER_DATABASE_URL: login("ponder"),
  DATABASE_SCHEMA: indexSchema,
  INDEX_GENERATION_ID: indexId,
  CHAIN_SCOPE_ID: indexId,
  PONDER_SQL_URL: z
    .string()
    .regex(/^http:\/\/(127\.0\.0\.1:[1-9]\d{0,4}|ponder:42069)\/sql$/)
    .refine((url) => URL.canParse(url)),
});
export type ActivationError =
  | MigrationError
  | {
      code:
        | "INVALID_MIGRATION_CONFIG"
        | "BOOTSTRAP_FAILED"
        | "LOCAL_HEAD_UNAVAILABLE"
        | "LOCAL_HEAD_INVALID"
        | "LOCAL_HEAD_READ_FAILED"
        | "LOCAL_HEAD_TIMEOUT"
        | "PONDER_NOT_READY";
    };
type Completed = Result<void, ActivationError>;
const invalid = err({ code: "INVALID_MIGRATION_CONFIG" } as const);

// The privileged, one-shot installer is never run on restart or upgrade.
// CREATE ROLE fails if a previous install already owns any of the logins.
async function install(env: z.output<typeof bootstrap>): Promise<Completed> {
  const secrets = [env.PONDER_PASSWORD, env.FUSION_PASSWORD, env.MIGRATOR_PASSWORD, env.READER_PASSWORD];
  if (new Set(secrets).size !== secrets.length || secrets.includes(new URL(env.POSTGRES_URL).password)) return invalid;
  const db = new Client({
    connectionString: env.POSTGRES_URL,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  });
  try {
    try {
      const ddl = await readFile(new URL("./bootstrap.sql", import.meta.url), "utf8");
      await db.connect();
      await db.query("BEGIN");
      await db.query(ddl);
      await db.query("ALTER ROLE ponder PASSWORD " + escapeLiteral(env.PONDER_PASSWORD));
      await db.query("ALTER ROLE fusion PASSWORD " + escapeLiteral(env.FUSION_PASSWORD));
      await db.query("ALTER ROLE migrator PASSWORD " + escapeLiteral(env.MIGRATOR_PASSWORD));
      await db.query("ALTER ROLE chain_reader PASSWORD " + escapeLiteral(env.READER_PASSWORD));
      await db.query("COMMIT");
      return ok(undefined);
    } finally {
      await db.end();
    }
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "BOOTSTRAP_FAILED" });
  }
}

const streamHead = pgTable("stream_head", {
  scopeId: text().notNull(),
  generationId: text().notNull(),
  streamId: text().notNull(),
  throughBlock: numeric({ precision: 78 }).notNull(),
  throughHash: text().notNull(),
});
const observed = z
  .array(
    z.object({
      scopeId: indexId,
      generationId: indexId,
      streamId: z.literal("local"),
      throughBlock: z.string().regex(/^\d+$/).transform(BigInt),
      throughHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    }),
  )
  .length(1);

async function publish(env: z.output<typeof activation>): Promise<Completed> {
  const owner = new URL(env.PONDER_DATABASE_URL);
  const migrator = new URL(env.MIGRATOR_DATABASE_URL);
  if (owner.host !== migrator.host || owner.pathname !== migrator.pathname || owner.password === migrator.password)
    return invalid;
  const scopeId = env.CHAIN_SCOPE_ID;
  const generationId = env.INDEX_GENERATION_ID;
  const client = createClient(env.PONDER_SQL_URL, { schema: { streamHead } });
  const controller = AbortSignal.timeout(10_000);
  try {
    // /ready alone does not imply that the local stream has a committed row.
    const ready = await fetch(new URL("/ready", env.PONDER_SQL_URL), { signal: controller, redirect: "error" });
    await ready.body?.cancel();
    if (controller.aborted) return err({ code: "LOCAL_HEAD_TIMEOUT" });
    if (!ready.ok) return err({ code: "PONDER_NOT_READY" });
    const query = client.db
      .select()
      .from(streamHead)
      .where(
        and(
          eq(streamHead.scopeId, scopeId),
          eq(streamHead.generationId, generationId),
          eq(streamHead.streamId, "local"),
        ),
      )
      .limit(2);
    const timeout = new Promise<undefined>((resolve) =>
      controller.addEventListener("abort", () => resolve(undefined), { once: true }),
    );
    const rows = await Promise.race([query, timeout]);
    if (controller.aborted) return err({ code: "LOCAL_HEAD_TIMEOUT" });
    if (Array.isArray(rows) && rows.length === 0) return err({ code: "LOCAL_HEAD_UNAVAILABLE" });
    const result = observed.safeParse(rows);
    if (!result.success) return err({ code: "LOCAL_HEAD_INVALID" });
    const [boundary] = result.data;
    if (boundary.scopeId !== scopeId || boundary.generationId !== generationId)
      return err({ code: "LOCAL_HEAD_INVALID" });
    return publishChainViews(
      { ponder: env.PONDER_DATABASE_URL, migrator: env.MIGRATOR_DATABASE_URL },
      {
        schema: env.DATABASE_SCHEMA,
        scopeId,
        generationId,
        throughBlock: boundary.throughBlock,
        throughHash: boundary.throughHash,
      },
    );
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof ReferenceError) throw cause;
    return err({ code: controller.aborted ? "LOCAL_HEAD_TIMEOUT" : "LOCAL_HEAD_READ_FAILED" });
  }
}

export async function runDatabaseCommand(operation: string, environment: unknown): Promise<Completed> {
  switch (operation) {
    case "bootstrap": {
      const settings = bootstrap.safeParse(environment);
      return settings.success ? install(settings.data) : invalid;
    }
    case "migrate": {
      const settings = migration.safeParse(environment);
      return settings.success ? migrateConsumer(settings.data.MIGRATOR_DATABASE_URL) : invalid;
    }
    case "publish": {
      const settings = activation.safeParse(environment);
      return settings.success ? publish(settings.data) : invalid;
    }
    default:
      return invalid;
  }
}
