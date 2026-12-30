import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { Pool } from "pg";
import type { Address } from "viem";
import { z } from "zod";
import { blockHash, contractAddress } from "../src/sources.js";
import type { BasketPrice, HeldAsset } from "./basket-prices.js";
import type { ReaderConfig } from "./manifest.js";
import { argument, type Observation, type ObservationQuery } from "./observations.js";
import type { VerifiedHead } from "./verification.js";

export type StoreError = { code: "READER_DATABASE_IO" | "STALE_PROOF" | "INVALID_BINDING" | "OBSERVATION_CONFLICT" };
type Stored<T> = Result<T, StoreError>;
type VaultPage = { queries: ObservationQuery[]; holdings: HeldAsset[]; next: Option<Address> };

const positive = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/)
  .transform(BigInt);
const previous = z.object({ number: positive, hash: blockHash, timestamp: positive, manifest_hash: blockHash });
const binding = z.object({
  vault: contractAddress,
  factory: contractAddress,
  version: z.union([z.literal(2), z.literal(5)]),
  assets: z.array(contractAddress).min(1).max(10),
  positions: z
    .array(z.object({ asset: contractAddress, child: contractAddress.nullable(), registration: blockHash.nullable() }))
    .max(10),
});

export function openReaderPool(config: ReaderConfig, onError: () => void): Pool {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 2,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    lock_timeout: 2000,
  });
  pool.on("error", onError);
  return pool;
}

export async function database<T>(run: () => Promise<Stored<T>>): Promise<Stored<T>> {
  try {
    return await run();
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "READER_DATABASE_IO" });
  }
}

export function readerStore(config: ReaderConfig, pool: Pool) {
  const { manifest, manifestHash, instanceId } = config;
  const { runtimeGeneration, sources, profile } = manifest;
  const [active] = sources;
  const scope = [config.scopeId, config.generationId];
  const identity = [...scope, runtimeGeneration, manifestHash];

  function lastHead(): Promise<Stored<Option<VerifiedHead>>> {
    return database<Option<VerifiedHead>>(async () => {
      const result = await pool.query(
        `SELECT block_number AS number, block_hash AS hash, block_timestamp AS timestamp, manifest_hash
         FROM chain_ops.verified_head WHERE scope_id=$1 AND generation_id=$2`,
        scope,
      );
      if (!result.rowCount) return ok(none());
      const parsed = previous.safeParse(result.rows[0]);
      if (!parsed.success || parsed.data.manifest_hash !== manifestHash) return err({ code: "STALE_PROOF" });
      const { number, hash, timestamp } = parsed.data;
      return ok(some({ number, hash, timestamp }));
    });
  }

  function invalidate(startedAt: Date): Promise<Stored<void>> {
    return database(async () => {
      await pool.query(
        `UPDATE chain_ops.verified_head SET invalidated=true WHERE scope_id=$1 AND generation_id=$2
         AND runtime_generation=$3 AND manifest_hash=$4 AND verified_at<=$5`,
        [...identity, startedAt],
      );
      return ok(undefined);
    });
  }

  function publish(head: VerifiedHead, startedAt: Date): Promise<Stored<void>> {
    const pin = manifest.profile === "fixture" ? null : manifest.pin;
    return database(async () => {
      const result = await pool.query(
        `INSERT INTO chain_ops.verified_head AS h
          (scope_id,generation_id,runtime_generation,manifest_hash,profile,chain_id,instance_id,pin_number,pin_hash,
           deployment_hash,factory,executor,block_number,block_hash,block_timestamp,verified_at,expires_at)
         SELECT $1,$2,$3,$4,$5,31337,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz,$15::timestamptz+interval '30 seconds'
         WHERE $15::timestamptz BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()+interval '1 second'
         ON CONFLICT (scope_id,generation_id) DO UPDATE SET block_number=excluded.block_number,
           block_hash=excluded.block_hash, block_timestamp=excluded.block_timestamp, verified_at=excluded.verified_at,
           expires_at=excluded.expires_at, invalidated=false
         WHERE h.manifest_hash=excluded.manifest_hash AND h.runtime_generation=excluded.runtime_generation
           AND h.verified_at<=excluded.verified_at AND (h.block_number<excluded.block_number OR
             (h.block_number=excluded.block_number AND h.block_hash=excluded.block_hash))`,
        [
          ...identity,
          profile,
          instanceId,
          pin?.blockNumber ?? null,
          pin?.blockHash ?? null,
          active.anchorHash,
          active.contracts.factory,
          active.contracts.executor,
          head.number,
          head.hash,
          head.timestamp,
          startedAt,
        ],
      );
      return result.rowCount === 1 ? ok(undefined) : err({ code: "STALE_PROOF" });
    });
  }

  // Before publication, or during an incompatible rebuild, only the
  // independent stock list can be sampled. Never block a head refresh here.
  function vaults(after: Option<Address>): Promise<Stored<VaultPage>> {
    return database<VaultPage>(async () => {
      const views = await pool.query("SELECT to_regclass('chain_v1.vault_binding') IS NOT NULL AS ready");
      if (views.rows[0]?.ready === false) return ok({ queries: [], holdings: [], next: none() });
      const result = await pool.query(
        `SELECT b.vault,p.factory,b.version,b.assets,
          (SELECT jsonb_agg(jsonb_build_object('asset',a.asset,'child',a.child_vault,'registration',r.route_digest)
             ORDER BY a.asset_index)
             FROM chain_v1.vault_asset a
             LEFT JOIN chain_v1.route_registration r ON r.scope_id=a.scope_id AND r.generation_id=a.generation_id
               AND r.stream_id=a.stream_id AND r.factory=p.factory AND r.asset=a.asset
             WHERE a.scope_id=b.scope_id AND a.generation_id=b.generation_id AND a.stream_id=b.stream_id
               AND a.vault=b.vault) AS positions
         FROM chain_v1.vault_binding b JOIN chain_v1.portfolio p USING (scope_id,generation_id,stream_id,vault)
         WHERE b.scope_id=$1 AND b.generation_id=$2 AND b.stream_id='local' AND b.vault>$3
         ORDER BY b.vault LIMIT 129`,
        [...scope, after.kind === "some" ? after.value : ""],
      );
      const parsed = z.array(binding).max(129).safeParse(result.rows);
      if (!parsed.success) return err({ code: "INVALID_BINDING" });
      const queries: ObservationQuery[] = [];
      const holdings: HeldAsset[] = [];
      for (const { vault, factory, version, assets, positions } of parsed.data.slice(0, 128)) {
        const source = sources.find(
          (source) =>
            source.contracts.factory === factory &&
            source.executionVersion === version &&
            source.issuanceModel !== "native",
        );
        if (!source || positions.length !== assets.length || positions.some((p, i) => p.asset !== assets[i]))
          return err({ code: "INVALID_BINDING" });
        for (const { asset, child, registration } of positions) {
          if (asset !== source.settlementToken && child === null)
            holdings.push({ asset, vault, factory, version, registration, executor: source.contracts.executor });
        }
        queries.push({ asset: vault, method: "totalSupply" }, { asset: vault, method: "closed" });
        if (version === 5) queries.push({ asset: vault, method: "cashBalance" });
        for (const argument of assets) queries.push({ asset: vault, method: "collateralBalance", argument });
      }
      return ok({ queries, holdings, next: parsed.data.length > 128 ? some(parsed.data[127].vault) : none() });
    });
  }

  function save(
    head: VerifiedHead,
    observations: readonly Observation[],
    prices: readonly BasketPrice[] = [],
  ): Promise<Stored<void>> {
    if (!observations.length) return Promise.resolve(ok(undefined));
    const rows = observations.map(({ source, query, value }) => ({
      source,
      asset: query.asset,
      method: query.method,
      argument: argument(query),
      raw_value: value.kind === "ok" ? value.value.toString() : null,
      failure: value.kind === "error" ? value.error.code : null,
    }));
    return database(async () => {
      const db = await pool.connect();
      let finished = false;
      try {
        await db.query("BEGIN");
        const result = await db.query(
          `INSERT INTO chain_ops.asset_observation AS a
           (scope_id,generation_id,runtime_generation,manifest_hash,block_number,block_hash,block_timestamp,
            measured_at,asset,source,method,argument,raw_value,failure)
         SELECT h.scope_id,h.generation_id,h.runtime_generation,h.manifest_hash,h.block_number,h.block_hash,
            h.block_timestamp,statement_timestamp(),r.*
         FROM chain_ops.verified_head h CROSS JOIN jsonb_to_recordset($7::jsonb)
           AS r(asset text,source text,method text,argument text,raw_value numeric,failure text)
         WHERE h.scope_id=$1 AND h.generation_id=$2 AND h.runtime_generation=$3 AND h.manifest_hash=$4
           AND h.block_number=$5 AND h.block_hash=$6 AND NOT h.invalidated AND h.expires_at>clock_timestamp()
         ON CONFLICT (scope_id,generation_id,runtime_generation,manifest_hash,block_hash,asset,source,method,argument)
         DO UPDATE SET raw_value=coalesce(a.raw_value,excluded.raw_value),
           failure=CASE WHEN a.raw_value IS NULL THEN excluded.failure END,
           measured_at=CASE WHEN a.raw_value IS NULL THEN excluded.measured_at ELSE a.measured_at END
         WHERE a.block_timestamp=excluded.block_timestamp AND a.block_number=excluded.block_number
           AND (a.raw_value IS NULL OR excluded.raw_value IS NULL OR a.raw_value=excluded.raw_value)`,
          [...identity, head.number, head.hash, JSON.stringify(rows)],
        );
        // Never publish the other rows in a batch that contradicts exact,
        // previously stored values at this hash.
        let accepted = result.rowCount === rows.length;
        const bound = [...identity, head.number, head.hash];
        if (accepted && prices.length) {
          const saved = await db.query(
            `INSERT INTO chain_ops.basket_price AS p
             (scope_id,generation_id,runtime_generation,manifest_hash,block_number,block_hash,block_timestamp,
              vault,factory,executor,asset,method,route_digest,numerator,denominator)
            SELECT h.scope_id,h.generation_id,h.runtime_generation,h.manifest_hash,h.block_number,h.block_hash,
              h.block_timestamp,r.*
            FROM chain_ops.verified_head h CROSS JOIN jsonb_to_recordset($7::jsonb)
              AS r(vault text,factory text,executor text,asset text,method text,registration text,numerator numeric,denominator numeric)
            WHERE h.scope_id=$1 AND h.generation_id=$2 AND h.runtime_generation=$3 AND h.manifest_hash=$4
              AND h.block_number=$5 AND h.block_hash=$6 AND NOT h.invalidated AND h.expires_at>clock_timestamp()
            ON CONFLICT (scope_id,generation_id,runtime_generation,manifest_hash,block_hash,vault,asset)
            DO UPDATE SET measured_at=p.measured_at
            WHERE p.factory=excluded.factory AND p.executor=excluded.executor AND p.method=excluded.method
              AND p.block_number=excluded.block_number AND p.block_timestamp=excluded.block_timestamp
              AND p.route_digest IS NOT DISTINCT FROM excluded.route_digest
              AND p.numerator=excluded.numerator AND p.denominator=excluded.denominator`,
            [
              ...bound,
              JSON.stringify(
                prices.map((row) => ({
                  ...row,
                  numerator: String(row.numerator),
                  denominator: String(row.denominator),
                })),
              ),
            ],
          );
          accepted = saved.rowCount === prices.length;
        }
        // A retry at an idle head only queues another valuation if it filled
        // a gap, or a further page added more observations.
        if (accepted && observations.some((row) => row.query.method === "collateralBalance")) {
          await db.query(
            `INSERT INTO chain_ops.basket_sample AS s
            SELECT $1,$2,$3,$4,$5,$6,max(block_timestamp),count(*) + (
              SELECT count(*) FROM chain_ops.basket_price WHERE scope_id=$1 AND generation_id=$2
                AND runtime_generation=$3 AND manifest_hash=$4 AND block_number=$5 AND block_hash=$6)
            FROM chain_ops.asset_observation WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3
              AND manifest_hash=$4 AND block_number=$5 AND block_hash=$6 AND failure IS NULL
              AND method IN ('collateralBalance','cashBalance','totalSupply')
            HAVING count(*) FILTER (WHERE method='collateralBalance')>0
            ON CONFLICT (scope_id,generation_id,runtime_generation,manifest_hash,block_hash)
            DO UPDATE SET evidence=excluded.evidence WHERE excluded.evidence>s.evidence`,
            bound,
          );
        }
        await db.query(accepted ? "COMMIT" : "ROLLBACK");
        finished = true;
        return accepted ? ok(undefined) : err({ code: "OBSERVATION_CONFLICT" });
      } finally {
        db.release(!finished);
      }
    });
  }
  return { lastHead, publish, invalidate, vaults, save };
}
