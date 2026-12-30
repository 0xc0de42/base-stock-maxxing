import { err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import { isAddress, isHash, zeroAddress, zeroHash, type Address, type Hash } from "viem";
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

const environment = z
  .object({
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
    PONDER_FACTORY_ADDRESS: z
      .string()
      .toLowerCase()
      .pipe(z.custom<Address>((value) => typeof value === "string" && isAddress(value) && value !== zeroAddress)),
    PONDER_FACTORY_BLOCK: height,
    PONDER_FACTORY_BLOCK_HASH: z
      .string()
      .toLowerCase()
      .pipe(z.custom<Hash>((value) => typeof value === "string" && isHash(value) && value !== zeroHash)),
    PONDER_END_BLOCK: height.optional(),
  })
  .refine(
    ({ PONDER_FACTORY_BLOCK, PONDER_END_BLOCK }) =>
      PONDER_END_BLOCK === undefined || PONDER_END_BLOCK >= PONDER_FACTORY_BLOCK,
    { path: ["PONDER_END_BLOCK"] },
  )
  .transform((env) => ({
    databaseUrl: env.DATABASE_URL,
    databaseSchema: env.DATABASE_SCHEMA,
    rpcUrl: env.PONDER_LOCAL_RPC_URL,
    scopeId: env.CHAIN_SCOPE_ID,
    generationId: env.INDEX_GENERATION_ID,
    factory: env.PONDER_FACTORY_ADDRESS,
    startBlock: env.PONDER_FACTORY_BLOCK,
    anchorHash: env.PONDER_FACTORY_BLOCK_HASH,
    endBlock: env.PONDER_END_BLOCK === undefined ? none<number>() : some(env.PONDER_END_BLOCK),
  }));

export type IndexerSettings = z.output<typeof environment>;
export type SettingsError = { code: "INVALID_INDEXER_SETTINGS"; fields: string[] };

// The fixture gets one node endpoint and one PostgreSQL login. Reject settings
// from the wallet, launcher, archive, reader and application before connecting.
function belongsToAnotherRole(key: string): boolean {
  return (
    key !== "PONDER_LOCAL_RPC_URL" &&
    (/^(?:PG[A-Z]|RPC_|ANVIL_|WALLET_|CHAIN_READER_|BACKEND_|STAGE_|FUSION_|PINATA_|CLANKER_)/.test(key) ||
      /(?:^|_)(?:RPC_URL|PRIVATE_KEY|SIGNER|MNEMONIC|VERIFIER|SQL_URL)(?:_|$)/.test(key))
  );
}

export function parseIndexerSettings(input: unknown): Result<IndexerSettings, SettingsError> {
  if (typeof input === "object" && input !== null) {
    const fields = Object.keys(input).filter(belongsToAnotherRole);
    if (fields.length > 0) return err({ code: "INVALID_INDEXER_SETTINGS", fields });
  }
  const parsed = environment.safeParse(input);
  if (!parsed.success) {
    return err({ code: "INVALID_INDEXER_SETTINGS", fields: parsed.error.issues.map((issue) => issue.path.join(".")) });
  }
  return ok(parsed.data);
}
