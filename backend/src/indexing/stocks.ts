import {
  err,
  ok,
  some,
  none,
  type ExecutionContext,
  type AssetSourceHealth,
  type AssetRow,
  type CatalogRow,
} from "@fusion/catalog-contracts";
import { z } from "zod";
import { normalizeCatalog } from "../assets/normalize.js";
import { unavailableSource } from "../assets/sourceHealth.js";
import { readCStocks } from "../catalog/cstocks.js";
import pins from "../catalog/cstockPools.json" with { type: "json" };
import { transaction } from "./database.js";
import { indexedExecution, type IndexedContext } from "./features.js";
import { address, uint } from "./model.js";

const reviewed = new Set(pins.pools.map(({ address }) => address.toLowerCase()));
const evidence = z.object({
  asset: address,
  kind: z.enum(["0", "1", "2", "3"]).nullable(),
  supply: uint.nullable(),
  measured_at: z.date().nullable(),
});

interface Stocks {
  health: AssetSourceHealth;
  rows: AssetRow[];
  supplies: Map<string, CatalogRow["supply"]>;
}

// A stock observation is immutable at its block. Freshness comes from the
// reader's current verified head, including when a quiet fork has not mined.
async function observations(ctx: IndexedContext, assets: string[]) {
  const { store, fork } = ctx;
  return transaction(store, async (db) => {
    const rows = await db.query(
      `SELECT asset,
       max(raw_value) FILTER (WHERE method='assetKind' AND source=$7 AND argument=asset) AS kind,
       max(raw_value) FILTER (WHERE method='totalSupply' AND source=asset AND argument IS NULL) AS supply,
       max(measured_at) FILTER (WHERE method='totalSupply' AND source=asset AND argument IS NULL) AS measured_at
       FROM chain_ops.canonical_observation
       WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3 AND manifest_hash=$4
         AND block_number=$5 AND block_hash=$6 AND method IN ('assetKind','totalSupply')
         AND failure IS NULL AND measured_at<=now() AND asset = ANY($8::text[])
       GROUP BY asset`,
      [
        store.scopeId,
        store.generationId,
        ctx.runtime.generation,
        ctx.manifestHash,
        ctx.blockNumber,
        ctx.blockHash,
        fork.executor,
        assets,
      ],
    );
    const parsed = z.array(evidence).safeParse(rows.rows);
    return parsed.success
      ? ok(new Map<string, z.output<typeof evidence>>(parsed.data.map((row) => [row.asset, row])))
      : err({ code: "INVALID_MARK" });
  });
}

export async function readStocks(ctx: IndexedContext): Promise<Stocks> {
  const directory = readCStocks();
  if (directory.kind === "error")
    return { health: unavailableSource("stocks", "invalid-data"), rows: [], supplies: new Map() };
  const measurements = await observations(
    ctx,
    directory.value.rows.map((row) => row.identity.address.toLowerCase()),
  );
  return projectStocks(
    directory.value,
    ctx.fork.factory,
    indexedExecution(ctx),
    { number: String(ctx.blockNumber), hash: ctx.blockHash },
    measurements.kind === "ok" ? measurements.value : new Map(),
  );
}

export function projectStocks(
  directory: { rows: CatalogRow[]; fetchedAtMs: number },
  deploymentId: string,
  execution: ExecutionContext,
  block: { number: string; hash: string },
  measurements: ReadonlyMap<string, Omit<z.output<typeof evidence>, "asset">>,
): Stocks {
  const supplies = new Map<string, CatalogRow["supply"]>();
  let missing = false;
  const rows = directory.rows.map((row): AssetRow => {
    const key = row.identity.address.toLowerCase();
    const observation = measurements.get(key);
    const enabled = reviewed.has(key) && observation?.kind === "1";
    if (!observation?.kind) missing = true;
    if (observation && observation.supply !== null && observation.measured_at) {
      const measured = observation.measured_at.getTime();
      supplies.set(key, {
        status: "available",
        value: { currency: row.identity, decimals: 8, raw: observation.supply.toString() },
        context: { source: "stocks", measuredAtMs: some(measured), fetchedAtMs: measured, block: some(block) },
      });
    }
    return {
      ...normalizeCatalog(row, deploymentId, execution),
      capabilities: enabled
        ? { status: "unverified", deploymentId }
        : { status: "unavailable", deploymentId, reason: "route-unavailable" },
    };
  });
  return {
    rows,
    supplies,
    health: {
      source: "stocks",
      enumeration: "complete",
      refresh: missing ? "refreshing" : "idle",
      status: missing ? "stale" : "healthy",
      reason: missing ? some("upstream-failure") : none(),
      fetchedAtMs: some(directory.fetchedAtMs),
    },
  };
}
