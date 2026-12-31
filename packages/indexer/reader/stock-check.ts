import { probeAmount } from "./probe.js";
import { setTimeout as delay } from "node:timers/promises";
import { ok } from "@fusion/catalog-contracts";
import { formatUnits, parseAbiItem, type Address } from "viem";
import type { Pool, ClientBase } from "pg";
import { z } from "zod";
import pins from "../../../backend/src/catalog/cstockPools.json" with { type: "json" };
import { blockHash, contractAddress } from "../src/sources.js";
import type { Fetcher } from "./verification.js";
import type { ReaderConfig } from "./manifest.js";
import { ordered, usdc } from "./route-policy.js";
import { call, routeRpc, type RouteRpc } from "./route-rpc.js";
import { database } from "./store.js";

const quoter = "0x1ddfec5058180c207f55bb77d95acdd0d8227868";
const buy = parseAbiItem(
  "function quoteExactOutputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
);
const sell = parseAbiItem(
  "function quoteExactInputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
);
const market = parseAbiItem("function stockPool(address) view returns(address)");
const first = parseAbiItem("function token0() view returns(address)");
const second = parseAbiItem("function token1() view returns(address)");
const slot = parseAbiItem("function slot0() view returns(uint160,int24,uint16,uint16,uint16,bool)");
const liquidity = parseAbiItem("function liquidity() view returns(uint128)");
const decimals = parseAbiItem("function decimals() view returns(uint8)");
const reviewed = new Map(pins.pools.map(({ address, pool }) => [address.toLowerCase(), contractAddress.parse(pool)]));
type Check =
  | { outcome: "ready"; cost: bigint; proceeds: bigint; spot: string }
  | { outcome: "unusable" | "buy_failed" | "sale_failed" | "rpc_failure" };

export async function checkStock(rpc: RouteRpc, executor: Address, asset: Address, pool: Address): Promise<Check> {
  const state = await rpc.batch("validation", [
    call(executor, market, asset),
    call(pool, first),
    call(pool, second),
    call(pool, slot),
    call(pool, liquidity),
    call(asset, decimals),
  ]);
  if (state.kind === "error") return { outcome: "rpc_failure" };
  const [[actual], [a], [b], [sqrt, , , , , open], [depth], [precision]] = state.value;
  const { currency0, currency1 } = ordered(usdc, asset);
  if (
    actual.toLowerCase() !== pool.toLowerCase() ||
    a.toLowerCase() !== currency0 ||
    b.toLowerCase() !== currency1 ||
    !open ||
    !sqrt ||
    !depth ||
    precision !== 8
  )
    return { outcome: "unusable" };
  const [tokens, dollars] = currency0 === usdc ? [sqrt * sqrt, 1n << 192n] : [1n << 192n, sqrt * sqrt];
  const amount = probeAmount(tokens, dollars);
  if (!amount) return { outcome: "unusable" };
  const purchase = await rpc.direct(call(quoter, buy, pool, usdc, amount, 0n));
  if (purchase.kind === "error") return { outcome: purchase.error.code === "REVERTED" ? "buy_failed" : "rpc_failure" };
  const [cost] = purchase.value;
  if (!cost) return { outcome: "buy_failed" };
  const sale = await rpc.direct(call(quoter, sell, pool, asset, amount, 0n));
  if (sale.kind === "error") return { outcome: sale.error.code === "REVERTED" ? "sale_failed" : "rpc_failure" };
  const [proceeds] = sale.value;
  if (!proceeds) return { outcome: "sale_failed" };
  return { outcome: "ready", cost, proceeds, spot: formatUnits((dollars * 10n ** 50n) / tokens, 48) };
}

const task = z.object({
  asset: contractAddress,
  executor: contractAddress,
  block_hash: blockHash,
  block_number: z.string().regex(/^\d+$/).transform(BigInt),
  block_timestamp: z.string().regex(/^\d+$/).transform(BigInt),
});
export async function runStocks(config: ReaderConfig, pool: Pool, signal: AbortSignal) {
  while (!signal.aborted) {
    const busy = await refreshStocks(
      {
        scopeId: config.scopeId,
        generationId: config.generationId,
        runtimeGeneration: config.manifest.runtimeGeneration,
        manifestHash: config.manifestHash,
        rpcUrl: config.rpcUrl,
      },
      pool,
      signal,
    );
    await delay(busy ? 75 : 1000, undefined, { signal }).catch((cause: unknown) => {
      if (!signal.aborted) throw cause;
    });
  }
}

type StockScope = {
  scopeId: string;
  generationId: string;
  runtimeGeneration: string;
  manifestHash: string;
  rpcUrl: string;
};
export async function refreshStocks(
  config: StockScope,
  pool: Pool | ClientBase,
  signal: AbortSignal,
  fetcher: Fetcher = fetch,
): Promise<boolean> {
  const key = [config.scopeId, config.generationId, config.runtimeGeneration, config.manifestHash];
  const published = await database(async () =>
    ok(
      (await pool.query("SELECT to_regclass('chain_ops.pending_review') IS NOT NULL AS ready")).rows[0]?.ready === true,
    ),
  );
  if (published.kind === "error" || !published.value) {
    if (published.kind === "error") console.warn(published.error.code);
    return false;
  }
  const work = await database(async () =>
    ok(
      (
        await pool.query(
          `SELECT o.asset,h.executor,h.block_hash,h.block_number,h.block_timestamp
 FROM chain_ops.verified_head h JOIN chain_ops.asset_observation o
 USING(scope_id,generation_id,runtime_generation,manifest_hash,block_number,block_hash)
 LEFT JOIN chain_ops.stock_check s ON s.scope_id=h.scope_id AND s.generation_id=h.generation_id
 AND s.runtime_generation=h.runtime_generation AND s.manifest_hash=h.manifest_hash AND s.executor=h.executor
 AND s.block_hash=h.block_hash AND s.asset=o.asset
 WHERE h.scope_id=$1 AND h.generation_id=$2 AND h.runtime_generation=$3 AND h.manifest_hash=$4
 AND NOT h.invalidated AND h.expires_at>now() AND o.source=h.executor AND o.method='assetKind'
 AND o.raw_value=1 AND o.asset=ANY($5) AND (s.asset IS NULL OR s.checked_at<now()-
 CASE WHEN s.outcome='rpc_failure' THEN interval '5 seconds' ELSE interval '60 seconds' END)
 AND NOT EXISTS (SELECT 1 FROM chain_ops.pending_review WHERE scope_id=$1 AND generation_id=$2)
 ORDER BY s.checked_at NULLS FIRST,o.asset LIMIT 2`,
          [...key, [...reviewed.keys()]],
        )
      ).rows,
    ),
  );
  const tasks = z.array(task).safeParse(work.kind === "ok" ? work.value : null);
  if (!tasks.success) console.warn("STOCK_CHECK_UNAVAILABLE");
  else
    await Promise.all(
      tasks.data.map(
        async ({ asset, executor, block_hash: hash, block_number: number, block_timestamp: timestamp }) => {
          const address = reviewed.get(asset);
          if (!address || signal.aborted) return;
          const rpc = routeRpc(
            config,
            { hash, number, timestamp },
            fetcher,
            { validation: 0, structural: 0, quotes: 0, simulations: 0, writes: 0 },
            new Map(),
            12000,
          );
          const check = await checkStock(rpc, executor, asset, address);
          const values = check.outcome === "ready" ? [check.cost, check.proceeds, check.spot] : [null, null, null];
          const saved = await database(async () => {
            await pool.query(
              `INSERT INTO chain_ops.stock_check(scope_id,generation_id,runtime_generation,manifest_hash,executor,asset,pool,block_number,block_hash,outcome,cost,proceeds,spot)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8::bigint,$9,$10,$11,$12,$13 FROM chain_ops.verified_head
 WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3 AND manifest_hash=$4 AND executor=$5
 AND block_number=$8::bigint AND block_hash=$9 AND NOT invalidated AND expires_at>now()
 ON CONFLICT(scope_id,generation_id,runtime_generation,manifest_hash,executor,asset)
 DO UPDATE SET pool=excluded.pool,block_number=excluded.block_number,block_hash=excluded.block_hash,checked_at=excluded.checked_at,
 outcome=excluded.outcome,cost=excluded.cost,proceeds=excluded.proceeds,spot=excluded.spot`,
              [...key, executor, asset, address, number, hash, check.outcome, ...values],
            );
            return ok(undefined);
          });
          if (saved.kind === "error") console.warn(saved.error.code);
        },
      ),
    );
  return tasks.success && tasks.data.length > 0;
}
