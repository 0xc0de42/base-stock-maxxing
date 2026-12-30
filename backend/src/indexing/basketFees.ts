import { err, ok } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { VaultFees } from "../assets/fusionProjection.js";
import { address, uint, type Outcome, type Scope } from "./model.js";

const fee = z.object({
  vault: address,
  deposit_rate: z.int().nonnegative(),
  withdrawal_rate: z.int().nonnegative(),
  accumulation_bps: z.int().min(0).max(10000),
  escrow: address,
  creator_recipient: address,
  protocol_recipient: address,
  earnings: uint,
  protocol: uint,
  balances: z.array(z.object({ recipient: address, credited: uint, claimed: uint, outstanding: uint })),
});

// Keep old recipients after a change and shared claims combined. Escrow
// liabilities are never part of a vault's retained cash or direct backing.
export async function readFees(db: PoolClient, scope: Scope): Promise<Outcome<Map<string, VaultFees>>> {
  const rows = await db.query(
    `
    WITH charged AS (
      SELECT vault,sum(creator_fee) AS earnings,sum(protocol_fee) AS protocol
      FROM chain_v1.fee_charge WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
      GROUP BY vault
    ), liabilities AS (
      SELECT escrow,currency,jsonb_agg(jsonb_build_object('recipient',recipient,'credited',credited::text,
        'claimed',claimed::text,'outstanding',outstanding::text)) AS balances
      FROM chain_v1.fee_balance WHERE scope_id=$1 AND generation_id=$2 AND stream_id='local'
      GROUP BY escrow,currency
    )
    SELECT b.vault,b.deposit_rate,b.withdrawal_rate,b.accumulation_bps,
      e.escrow,e.creator_recipient,e.protocol_recipient,c.earnings,c.protocol,
      coalesce(l.balances,'[]'::jsonb) AS balances
    FROM chain_v1.vault_binding b
    JOIN chain_v1.fee_escrow e USING (scope_id,generation_id,stream_id,source_id,version,settlement_token,vault,creation_event_id)
    JOIN charged c ON c.vault=b.vault
    LEFT JOIN liabilities l ON l.escrow=e.escrow AND l.currency=b.settlement_token
    WHERE b.scope_id=$1 AND b.generation_id=$2 AND b.stream_id='local' AND b.version=5`,
    [scope.scopeId, scope.generationId],
  );
  const parsed = z.array(fee).safeParse(rows.rows);
  if (!parsed.success) return err({ code: "COVERAGE_GAP" });
  const result = new Map<string, VaultFees>();
  for (const f of parsed.data) {
    const balances = new Map(f.balances.map(({ recipient, ...balance }) => [recipient, balance]));
    if (
      f.balances.some((b) => b.claimed + b.outstanding !== b.credited) ||
      f.balances.reduce((total, b) => total + b.credited, 0n) !== f.earnings + f.protocol
    )
      continue;
    result.set(f.vault, {
      depositRate: f.deposit_rate,
      withdrawalRate: f.withdrawal_rate,
      accumulationBps: f.accumulation_bps,
      escrow: f.escrow,
      creatorRecipient: f.creator_recipient,
      protocolRecipient: f.protocol_recipient,
      creatorEarnings: f.earnings,
      balances,
    });
  }
  return ok(result);
}
