import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { indexConnection, invalidIndexField } from "../../catalog-contracts/src/index-connections.js";

const reader = indexConnection("chain_reader")
  .extend({
    EXPECTED_CHAIN_ID: z.literal("31337"),
    CHAIN_READER_RPC_URL: z.literal("http://127.0.0.1:8545"),
    FUSION_VALUATION_INTERVAL_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(15_000).max(120_000)),
  })
  .transform((env) => ({
    databaseUrl: env.DATABASE_URL,
    scopeId: env.CHAIN_SCOPE_ID,
    generationId: env.INDEX_GENERATION_ID,
    chainId: Number(env.EXPECTED_CHAIN_ID),
    rpcUrl: env.CHAIN_READER_RPC_URL,
    valuationIntervalMs: env.FUSION_VALUATION_INTERVAL_MS,
  }));

export type ReaderSettings = z.output<typeof reader>;
export type ReaderSettingsError = { code: "INVALID_READER_SETTINGS"; field: string };

export function parseReaderSettings(input: unknown): Result<ReaderSettings, ReaderSettingsError> {
  const result = reader.safeParse(input);
  return result.success
    ? ok(result.data)
    : err({ code: "INVALID_READER_SETTINGS", field: invalidIndexField(result.error) });
}
