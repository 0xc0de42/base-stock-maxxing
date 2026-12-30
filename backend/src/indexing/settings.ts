import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { indexConnection, invalidIndexField } from "../../../packages/catalog-contracts/src/index-connections.js";

// Both GET queries and EventSource use this one private origin. Loopback
// supports the disposable fixture's assigned port, excluding node and ingress.
const sqlUrl = z
  .string()
  .regex(/^http:\/\/(?:127\.0\.0\.1:[1-9]\d{0,4}|ponder:42069)\/sql$/)
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && !["8080", "8545", "8546", "18567"].includes(url.port);
  });

const consumer = indexConnection("fusion")
  .extend({ PONDER_SQL_URL: sqlUrl })
  .transform((env) => ({
    databaseUrl: env.DATABASE_URL,
    ponderSqlUrl: env.PONDER_SQL_URL,
    scopeId: env.CHAIN_SCOPE_ID,
    generationId: env.INDEX_GENERATION_ID,
  }));

export type ConsumerSettings = z.output<typeof consumer>;
export type ConsumerSettingsError = { code: "INVALID_CONSUMER_SETTINGS"; field: string };

export function parseConsumerSettings(input: unknown): Result<ConsumerSettings, ConsumerSettingsError> {
  const result = consumer.safeParse(input);
  return result.success
    ? ok(result.data)
    : err({ code: "INVALID_CONSUMER_SETTINGS", field: invalidIndexField(result.error) });
}
