import { err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import {
  activeExecutor,
  contractAddress,
  blockHash,
  jsonSetting,
  localSources,
  forkPin,
  type ForkPin,
} from "./src/sources.js";
import { z } from "zod";

export const indexId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/);
export const indexSchema = z.string().regex(/^ponder_g[a-z0-9_]{1,37}$/);
const height = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.int().nonnegative());
const database = z.url({ protocol: /^postgres(ql)?$/ }).refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    url.username === "ponder" &&
    url.hostname !== "" &&
    url.pathname.length > 1 &&
    !url.search &&
    !url.hash
  );
});

const common = z.object({
  DATABASE_URL: database,
  DATABASE_SCHEMA: indexSchema,
  DATABASE_PRIVATE_URL: z.never().optional(),
  DATABASE_VIEWS_SCHEMA: z.never().optional(),
  CHAIN_SCOPE_ID: indexId,
  INDEX_GENERATION_ID: indexId,
  PONDER_LOCAL_RPC_URL: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/)
    .refine((value) => URL.canParse(value)),
  PONDER_END_BLOCK: height.optional(),
});

function shared(env: z.output<typeof common>) {
  return {
    databaseUrl: env.DATABASE_URL,
    databaseSchema: env.DATABASE_SCHEMA,
    rpcUrl: env.PONDER_LOCAL_RPC_URL,
    scopeId: env.CHAIN_SCOPE_ID,
    generationId: env.INDEX_GENERATION_ID,
    endBlock: env.PONDER_END_BLOCK === undefined ? none<number>() : some(env.PONDER_END_BLOCK),
  };
}

const fixture = common
  .extend({
    PONDER_FACTORY_ADDRESS: contractAddress,
    PONDER_FACTORY_BLOCK: height,
    PONDER_FACTORY_BLOCK_HASH: blockHash,
    PONDER_LOCAL_PIN: z.never().optional(),
    PONDER_BASE_RPC_URL: z.never().optional(),
    CLANKER_INDEX_ENABLED: z.never().optional(),
    CLANKER_BACKFILL_HOURS: z.never().optional(),
  })
  .refine(
    ({ PONDER_FACTORY_BLOCK, PONDER_END_BLOCK }) =>
      PONDER_END_BLOCK === undefined || PONDER_END_BLOCK >= PONDER_FACTORY_BLOCK,
    { path: ["PONDER_END_BLOCK"] },
  )
  .transform((env) => ({
    ...shared(env),
    mode: "fixture" as const,
    factory: env.PONDER_FACTORY_ADDRESS,
    startBlock: env.PONDER_FACTORY_BLOCK,
    anchorHash: env.PONDER_FACTORY_BLOCK_HASH,
  }));

export type BaseSettings = { url: string; pin: ForkPin; hours: number };
const archive = z.url().refine((value) => {
  const url = URL.parse(value);
  return (
    url &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port))
  );
});

const local = common
  .extend({
    PONDER_LOCAL_SOURCES: jsonSetting.pipe(localSources),
    CLANKER_INDEX_ENABLED: z.enum(["0", "1"]).default("0"),
    CLANKER_BACKFILL_HOURS: height.pipe(z.int().min(1).max(168)).optional(),
    PONDER_BASE_RPC_URL: archive.optional(),
    PONDER_LOCAL_PIN: jsonSetting.pipe(forkPin).optional(),
    PONDER_FACTORY_ADDRESS: z.never().optional(),
    PONDER_FACTORY_BLOCK: z.never().optional(),
    PONDER_FACTORY_BLOCK_HASH: z.never().optional(),
  })
  .refine(
    ({ PONDER_LOCAL_SOURCES, PONDER_END_BLOCK }) =>
      PONDER_END_BLOCK === undefined || PONDER_LOCAL_SOURCES.every((item) => item.deploymentBlock <= PONDER_END_BLOCK),
    { path: ["PONDER_END_BLOCK"] },
  )
  .refine(
    ({ PONDER_LOCAL_SOURCES: sources, PONDER_LOCAL_PIN: pin }) => {
      const [active] = sources;
      const executor = activeExecutor(sources);
      if (active?.issuanceModel !== "clanker-vault") return false;
      if (active.routePolicyVersion === undefined) return !pin;
      return (
        !!executor &&
        active.settlementToken === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" &&
        (!pin ||
          (executor.deploymentBlock > pin.blockNumber &&
            sources.every((item) => item.deploymentBlock > pin.blockNumber)))
      );
    },
    { path: ["PONDER_LOCAL_PIN"] },
  )
  .refine(
    (env) =>
      env.CLANKER_INDEX_ENABLED === "1"
        ? !!env.PONDER_BASE_RPC_URL && !!env.PONDER_LOCAL_PIN && env.PONDER_BASE_RPC_URL !== env.PONDER_LOCAL_RPC_URL
        : !env.PONDER_BASE_RPC_URL && env.CLANKER_BACKFILL_HOURS === undefined,
    { path: ["CLANKER_INDEX_ENABLED"] },
  )
  .transform((env) => {
    const sources = env.PONDER_LOCAL_SOURCES;
    const factory = sources.reduce((a, b) => (a.deploymentBlock <= b.deploymentBlock ? a : b));
    const executor = activeExecutor(sources);
    const first = executor && executor.deploymentBlock < factory.deploymentBlock ? executor : factory;
    return {
      ...shared(env),
      mode: "local" as const,
      base:
        env.PONDER_BASE_RPC_URL && env.PONDER_LOCAL_PIN
          ? some({ url: env.PONDER_BASE_RPC_URL, pin: env.PONDER_LOCAL_PIN, hours: env.CLANKER_BACKFILL_HOURS ?? 1 })
          : none<BaseSettings>(),
      sources,
      pin: env.PONDER_LOCAL_PIN ? some(env.PONDER_LOCAL_PIN) : none<ForkPin>(),
      factory: factory.contracts.factory,
      startBlock: first.deploymentBlock,
      anchorHash: first.anchorHash,
    };
  });

export type IndexerSettings = z.output<typeof fixture> | z.output<typeof local>;
export type SettingsError = { code: "INVALID_INDEXER_SETTINGS"; fields: string[] };

// Reject cross-role credentials, stale provider aliases and legacy bounds before connecting.
function belongsToAnotherRole(key: string): boolean {
  return (
    !["PONDER_LOCAL_RPC_URL", "PONDER_BASE_RPC_URL", "CLANKER_INDEX_ENABLED", "CLANKER_BACKFILL_HOURS"].includes(key) &&
    (/^(?:PG[A-Z]|RPC_|ANVIL_|WALLET_|CHAIN_READER_|BACKEND_|STAGE_|FUSION_|PINATA_|CLANKER_|CATALOG_INDEX_|PONDER_BASE_)/.test(
      key,
    ) ||
      /(?:^|_)(?:RPC_URL|PRIVATE_KEY|SIGNER|MNEMONIC|VERIFIER|SQL_URL)(?:_|$)/.test(key))
  );
}

export function parseIndexerSettings(input: unknown): Result<IndexerSettings, SettingsError> {
  if (typeof input === "object" && input !== null) {
    const fields = Object.keys(input).filter(belongsToAnotherRole);
    if (fields.length > 0) return err({ code: "INVALID_INDEXER_SETTINGS", fields });
  }
  const environment = typeof input === "object" && input !== null && "PONDER_LOCAL_SOURCES" in input ? local : fixture;
  const parsed = environment.safeParse(input);
  if (!parsed.success) {
    return err({ code: "INVALID_INDEXER_SETTINGS", fields: parsed.error.issues.map((issue) => issue.path.join(".")) });
  }
  return ok(parsed.data);
}
