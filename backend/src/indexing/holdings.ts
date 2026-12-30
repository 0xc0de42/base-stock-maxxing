import { err, ok, type Option } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { BlockRef } from "../../../packages/fusion-read/src/types.js";
import { integer, scale, type VaultSpot } from "../assets/spotBacking.js";
import type { IndexedContext } from "./features.js";
import { address, uint, type Outcome } from "./model.js";
import type { Registry } from "./registry.js";

export interface Spot extends VaultSpot {
  metadata: string | null;
  holders: bigint | null;
  observed: boolean;
}
const positive = z
  .string()
  .regex(/^[1-9][0-9]{0,289}$/)
  .transform(BigInt);
const amount = uint.nullable();
const holding = z.object({
  index: z.int().nonnegative(),
  asset: address,
  child: address.nullable(),
  quantity: amount,
  observed: amount,
  child_balance: amount,
  numerator: positive.nullable(),
  denominator: positive.nullable(),
});
const vault = z.object({
  vault: address,
  factory: address,
  implementation: address,
  executor: address,
  version: z.union([z.literal(2), z.literal(5)]),
  settlement_token: address,
  assets: z.array(address).min(1).max(10),
  metadata_uri: z.string().nullable(),
  supply: amount,
  cash: amount,
  holders: amount,
  closed: z.boolean().nullable(),
  observed_supply: amount,
  observed_cash: amount,
  observed_closed: amount,
  total: amount,
  positions: z.array(holding).max(10),
});

export function label(value: Option<string>, fallback: string, limit: number): string {
  return value.kind === "some" && value.value.length <= limit ? value.value : fallback;
}

// Only the live query may consume the rolling state projection. A retained
// sample uses immutable binding data plus measurements at its exact hash.
export async function readHoldings(
  db: PoolClient,
  ctx: IndexedContext,
  block: BlockRef,
  registry: Registry,
  mode: "live" | "sample",
): Promise<Outcome<Map<string, Spot>>> {
  const { store, runtime } = ctx;
  const live = mode === "live";
  const rows = await db.query(
    `
    WITH measurements AS MATERIALIZED (
      SELECT asset,method,argument,raw_value FROM chain_ops.canonical_observation
      WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3 AND manifest_hash=$4
        AND block_number=$5 AND block_hash=$6 AND measured_at<=now() AND failure IS NULL AND source=asset
        AND method IN ('totalSupply','closed','cashBalance','collateralBalance')
    ), balances AS (
      SELECT asset AS vault,max(raw_value) FILTER (WHERE method='totalSupply') AS observed_supply,
        max(raw_value) FILTER (WHERE method='cashBalance') AS observed_cash,
        max(raw_value) FILTER (WHERE method='closed') AS observed_closed
      FROM measurements WHERE argument IS NULL GROUP BY asset
    ), prices AS MATERIALIZED (
      SELECT vault,asset,numerator,denominator FROM chain_ops.canonical_price
      WHERE scope_id=$1 AND generation_id=$2 AND runtime_generation=$3 AND manifest_hash=$4
        AND block_number=$5 AND block_hash=$6
    ), holders AS (
      SELECT vault,count(*) FILTER (WHERE balance>0) AS holders,sum(balance) AS total FROM chain_v1.position
      WHERE $7 AND scope_id=$1 AND generation_id=$2 AND stream_id='local' GROUP BY vault
    ), assets AS (
      SELECT a.vault,jsonb_agg(jsonb_build_object('index',a.asset_index,'asset',a.asset,'child',a.child_vault,
        'quantity',CASE WHEN $7 THEN a.collateral::text END,'observed',m.raw_value::text,
        'child_balance',child.balance::text,
        'numerator',r.numerator::text,'denominator',r.denominator::text) ORDER BY a.asset_index) AS positions
      FROM chain_v1.vault_asset a
      LEFT JOIN chain_v1.position child ON $7 AND child.scope_id=a.scope_id AND child.generation_id=a.generation_id
        AND child.stream_id=a.stream_id AND child.vault=a.child_vault AND child.holder=a.vault
      LEFT JOIN prices r ON r.vault=a.vault AND r.asset=a.asset
      LEFT JOIN measurements m ON m.asset=a.vault AND m.method='collateralBalance' AND m.argument=a.asset
      WHERE a.scope_id=$1 AND a.generation_id=$2 AND a.stream_id='local' GROUP BY a.vault
    )
    SELECT b.vault,p.factory,b.version,b.settlement_token,b.implementation,f.executor,b.metadata_uri,b.assets,
      s.supply,s.closed,s.cash_balance AS cash,h.holders,h.total,m.observed_supply,m.observed_cash,m.observed_closed,
      coalesce(a.positions,'[]'::jsonb) AS positions
    FROM chain_v1.vault_binding b
    JOIN chain_v1.portfolio p USING (scope_id,generation_id,stream_id,source_id,vault,creation_event_id)
    JOIN chain_v1.factory_binding f USING (scope_id,generation_id,stream_id,source_id,version,settlement_token,implementation)
    JOIN chain_v1.checkpoint c ON c.scope_id=b.scope_id AND c.generation_id=b.generation_id AND c.stream_id=b.stream_id
      AND c.through_block=b.binding_block AND c.through_hash=b.binding_hash
    JOIN chain_v1.checkpoint cp ON cp.scope_id=f.scope_id AND cp.generation_id=f.generation_id AND cp.stream_id=f.stream_id
      AND cp.through_block=f.binding_block AND cp.through_hash=f.binding_hash
    LEFT JOIN chain_v1.vault_state s ON $7 AND s.scope_id=b.scope_id AND s.generation_id=b.generation_id
      AND s.stream_id=b.stream_id AND s.vault=b.vault
    LEFT JOIN holders h ON h.vault=b.vault
    LEFT JOIN balances m ON m.vault=b.vault
    LEFT JOIN assets a ON a.vault=b.vault
    WHERE b.scope_id=$1 AND b.generation_id=$2 AND b.stream_id='local' AND p.launch_block<=$5`,
    [store.scopeId, store.generationId, runtime.generation, ctx.manifestHash, block.number, block.hash, live],
  );
  const parsed = z.array(vault).safeParse(rows.rows);
  const gap = err({ code: "COVERAGE_GAP" } as const);
  if (!parsed.success) return gap;
  const manifest = runtime.manifest;
  const sources =
    manifest.executionVersion === 2
      ? [manifest]
      : [manifest, ...(manifest.previousVaultDeployments ?? []), manifest.previousIndexDeployment];
  const registrations = new Map(registry.deposits.map(({ value }) => [value.vault, value]));
  const bindings = new Map<string, z.output<typeof vault>>(parsed.data.map((b) => [b.vault, b]));
  const markets = new Map<string, Spot>();
  for (const b of parsed.data) {
    const registration = registrations.get(b.vault);
    const deployment = sources.find((item) => item?.contracts.factory.toLowerCase() === b.factory);
    if (
      !deployment ||
      !registration ||
      registration.factory !== b.factory ||
      b.version !== deployment.executionVersion ||
      b.executor !== deployment.contracts.executor.toLowerCase() ||
      b.implementation !== deployment.contracts.implementation.toLowerCase() ||
      b.settlement_token !== deployment.settlementToken.toLowerCase() ||
      new Set(b.assets).size !== b.assets.length
    )
      return gap;
    if (
      live &&
      ((b.observed_supply !== null && b.observed_supply !== b.supply) ||
        (b.observed_cash !== null && b.observed_cash !== b.cash) ||
        (b.observed_closed !== null && (b.closed === null || b.observed_closed !== BigInt(Number(b.closed)))) ||
        (b.supply !== null && b.total !== null && b.total !== b.supply) ||
        (b.closed === true && b.supply !== 0n))
    )
      return gap;
    const supply = (live ? b.supply : b.observed_supply) ?? undefined;
    const cash = live ? b.cash : b.observed_cash;
    const positions: VaultSpot["positions"] = [];
    let legs = 0,
      depth = 0;
    for (const [index, asset] of b.assets.entries()) {
      const p = b.positions.find((item) => item.index === index);
      if (p && (p.asset !== asset || (live && p.observed !== null && p.quantity !== p.observed))) return gap;
      const quantity = (live ? p?.quantity : p?.observed) ?? undefined;
      const child = b.version === 5 && registrations.get(asset)?.factory === b.factory;
      if (p && p.child !== (child ? asset : null)) return gap;
      if (child) {
        // A transfer directly to a parent can donate shares. Its tracked
        // collateral is a lower bound on the balance, never the reverse.
        if (
          live &&
          p &&
          quantity !== undefined &&
          quantity > 0n &&
          (p.child_balance === null || p.child_balance < quantity)
        )
          return gap;
        depth = 1;
        legs += bindings.get(asset)?.assets.length ?? 0;
        positions.push({ kind: "child", address: asset, quantity });
      } else {
        legs++;
        const value =
          quantity === undefined
            ? undefined
            : asset === b.settlement_token || quantity === 0n
              ? integer(quantity)
              : p?.numerator && p.denominator
                ? scale({ n: p.numerator, d: p.denominator }, quantity, 1n)
                : undefined;
        positions.push({ kind: "token", address: asset, quantity, value });
      }
    }
    if (b.version === 5 && cash !== 0n)
      positions.push({
        kind: "cash",
        address: b.settlement_token,
        quantity: cash ?? undefined,
        value: cash === null ? undefined : integer(cash),
      });
    markets.set(b.vault, {
      address: b.vault,
      name: label(registration.name, b.vault, 256),
      metadata: b.metadata_uri,
      supply,
      positions,
      legs,
      depth,
      holders: b.holders,
      observed: b.observed_supply !== null && b.positions.some((p) => p.observed !== null),
    });
  }
  return ok(markets);
}
