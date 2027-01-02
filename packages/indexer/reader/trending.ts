import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Option } from "@fusion/catalog-contracts";
import { z } from "zod";
import { blockHash, contractAddress } from "../src/sources.js";
import type { Pool } from "pg";
import { fetchTrending } from "../../../backend/src/catalog/clankerTrending.js";
import { pairTypeOf } from "../src/base/events.js";
import type { Hint, HistoricalFailure } from "./historical-launch.js";
import { verification, type Fetcher } from "./verification.js";
import type { ReaderConfig } from "./manifest.js";
import { database } from "./store.js";

function nullable<T>(value: Option<T>) {
  return value.kind === "some" ? value.value : null;
}

type ProofOutcome = HistoricalFailure["code"] | "MISSING_HINT" | "UPSTREAM_FAILURE" | "VERIFIED";

async function recordProof(
  pool: Pool,
  key: string[],
  address: string,
  transaction: string | null,
  outcome: ProofOutcome,
) {
  const result = await database(async () => {
    await pool.query(
      `INSERT INTO chain_ops.trending_proof(scope_id,generation_id,pin_hash,token,transaction_hash,outcome)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(scope_id,generation_id,pin_hash,token) DO UPDATE
 SET transaction_hash=excluded.transaction_hash,outcome=excluded.outcome,checked_at=excluded.checked_at`,
      [...key, address, transaction, outcome],
    );
    return ok(undefined);
  });
  if (result.kind === "error") console.warn("TRENDING_PROOF_UNAVAILABLE", result.error.code);
}

export async function discoverTrending(
  config: ReaderConfig,
  pool: Pool,
  hints: Hint[],
  signal: AbortSignal,
  fetcher: Fetcher = fetch,
) {
  if (config.manifest.profile === "fixture" || !hints.length) return;
  const { pin } = config.manifest;
  const key = [config.scopeId, config.generationId, pin.blockHash];
  const known = await database(async () => {
    const rows = await pool.query<{ token: string }>(
      `SELECT token FROM chain_ops.historical_launch WHERE scope_id=$1 AND generation_id=$2 AND pin_hash=$3 AND token=ANY($4)
       AND (version <> 'v5' OR (name IS NOT NULL AND symbol IS NOT NULL))`,
      [...key, hints.map((hint) => hint.address)],
    );
    // A launch can leave the ranking before its first successful label read.
    // Retry a bounded sample using only the original verified transaction.
    const pending = await pool.query(
      `SELECT token AS address,transaction_hash AS transaction FROM chain_ops.historical_launch
       WHERE scope_id=$1 AND generation_id=$2 AND pin_hash=$3 AND version='v5'
         AND (name IS NULL OR symbol IS NULL) AND NOT (token=ANY($4))
       ORDER BY random() LIMIT 4`,
      [...key, hints.map((hint) => hint.address)],
    );
    const retries = z.array(z.object({ address: contractAddress, transaction: blockHash })).safeParse(pending.rows);
    if (!retries.success) return err({ code: "INVALID_BINDING" } as const);
    return ok({
      complete: new Set(rows.rows.map((row) => row.token)),
      retries: retries.data,
    });
  });
  if (known.kind === "error") return console.warn("HISTORICAL_DISCOVERY_UNAVAILABLE", known.error.code);
  const reader = verification(config, fetcher);
  for (const hint of [...hints, ...known.value.retries]) {
    if (signal.aborted) return;
    if (known.value.complete.has(hint.address)) continue;
    let result = await reader.historical(hint);
    for (const wait of [250, 1000]) {
      if (result.kind === "ok" || !["RPC_TIMEOUT", "HEAD_UNAVAILABLE"].includes(result.error.code)) break;
      await delay(wait);
      if (signal.aborted) return;
      result = await reader.historical(hint);
    }
    if (result.kind === "error") {
      const { code } = result.error;
      await recordProof(
        pool,
        key,
        hint.address,
        hint.transaction,
        code === "POST_PIN" ||
          code === "POST_PIN_HINT" ||
          code === "INVALID_HISTORICAL_LAUNCH" ||
          code === "UNSUPPORTED_FACTORY"
          ? code
          : "UPSTREAM_FAILURE",
      );
      continue;
    }
    const { launch, eventId, blockNumber, blockHash, timestamp, transaction, transactionIndex, logIndex } =
      result.value;
    const saved = await database(async () => {
      await pool.query(
        `INSERT INTO chain_ops.historical_launch AS prior
         (scope_id,generation_id,pin_hash,pin_number,event_id,block_number,block_hash,block_timestamp,
          transaction_hash,transaction_index,log_index,token,issuer,version,paired,pool_id,position_id,name,symbol,pair_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         ON CONFLICT (scope_id,generation_id,pin_hash,token) DO UPDATE
           SET name=coalesce(prior.name,excluded.name),symbol=coalesce(prior.symbol,excluded.symbol)
           WHERE prior.event_id=excluded.event_id AND prior.version='v5'
             AND ((prior.name IS NULL AND excluded.name IS NOT NULL)
               OR (prior.symbol IS NULL AND excluded.symbol IS NOT NULL))`,
        [
          ...key,
          pin.blockNumber,
          eventId,
          blockNumber,
          blockHash,
          timestamp,
          transaction,
          transactionIndex,
          logIndex,
          launch.token,
          launch.factory,
          launch.version,
          nullable(launch.paired),
          nullable(launch.poolId),
          nullable(launch.positionId),
          nullable(launch.name),
          nullable(launch.symbol),
          launch.paired.kind === "some" ? pairTypeOf(launch.paired.value) : null,
        ],
      );
      return ok(undefined);
    });
    if (saved.kind === "error") console.warn("HISTORICAL_DISCOVERY_UNAVAILABLE", saved.error.code);
    await recordProof(pool, key, hint.address, hint.transaction, saved.kind === "ok" ? "VERIFIED" : "UPSTREAM_FAILURE");
  }
}

export async function runTrending(config: ReaderConfig, pool: Pool, signal: AbortSignal) {
  if (config.manifest.profile === "fixture") return;
  while (!signal.aborted) {
    const result = await fetchTrending(signal);
    if (signal.aborted) return;
    if (result.kind === "error") console.warn("CLANKER_TRENDING_UNAVAILABLE", result.error.code);
    else {
      const saved = await database(async () => {
        await pool.query(
          `INSERT INTO chain_ops.clanker_trending(scope_id,generation_id,tokens) VALUES ($1,$2,$3)
           ON CONFLICT (scope_id,generation_id) DO UPDATE SET tokens=EXCLUDED.tokens,fetched_at=EXCLUDED.fetched_at`,
          [
            config.scopeId,
            config.generationId,
            JSON.stringify(
              result.value.map(({ address, name, symbol, market }) => ({
                address,
                name,
                symbol,
                market,
              })),
            ),
          ],
        );
        return ok(undefined);
      });
      if (saved.kind === "error") console.warn("CLANKER_TRENDING_UNAVAILABLE", saved.error.code);
      else {
        for (const token of result.value)
          if (token.transaction.kind === "none")
            await recordProof(
              pool,
              [config.scopeId, config.generationId, config.manifest.pin.blockHash],
              token.address,
              null,
              "MISSING_HINT",
            );
        await discoverTrending(
          config,
          pool,
          result.value.flatMap(({ address, transaction, deployedAt }) =>
            transaction.kind === "some"
              ? [
                  {
                    address,
                    transaction: transaction.value,
                    deployedAt: deployedAt.kind === "some" ? deployedAt.value : undefined,
                  },
                ]
              : [],
          ),
          signal,
        );
      }
    }
    await delay(60_000, undefined, { signal }).catch((cause: unknown) => {
      if (!signal.aborted) throw cause;
    });
  }
}
