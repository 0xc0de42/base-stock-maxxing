import { err, ok, type Result, none, some, type Option } from "@fusion/catalog-contracts";
import { parseTokenAmount, type AmountFailure, type InputFailure } from "../live/units";
import type { IndexCreateInput, IndexFeeQuote, NestedIndexFees, StrategyWeights } from "./types";

const SCALE = 100_000_000n;
const ceilDiv = (amount: bigint, divisor: bigint) => (amount + divisor - 1n) / divisor;

/** The fee settings as the vault contract stores them. */
export interface VaultFeePolicy {
  depositRate: bigint;
  withdrawalRate: bigint;
  accumulationBps: bigint;
}
/** 2% to buy, 2% to sell and 70% accumulation: what `vaultFeeConfig` answers without an input. */
export const DEFAULT_VAULT_FEES: VaultFeePolicy = {
  depositRate: 2_000_000n,
  withdrawalRate: 2_000_000n,
  accumulationBps: 7_000n,
};

export function vaultFeeConfig(
  input?: IndexCreateInput["fees"],
): Result<VaultFeePolicy, AmountFailure | InputFailure<"FEES_OUT_OF_RANGE">> {
  const deposit = parseTokenAmount(input?.depositPercent ?? "2", 2);
  if (deposit.kind === "error") return deposit;
  const withdrawal = parseTokenAmount(input?.withdrawalPercent ?? "2", 2);
  if (withdrawal.kind === "error") return withdrawal;
  const accumulation = parseTokenAmount(input?.accumulationPercent ?? "70", 2);
  if (accumulation.kind === "error") return accumulation;
  const config: VaultFeePolicy = {
    depositRate: deposit.value * 10_000n,
    withdrawalRate: withdrawal.value * 10_000n,
    accumulationBps: accumulation.value,
  };
  if (
    config.depositRate < 1_000_000n ||
    config.depositRate > 10_000_000n ||
    config.withdrawalRate < 1_000_000n ||
    config.withdrawalRate > 10_000_000n ||
    config.accumulationBps < 0n ||
    config.accumulationBps > 10_000n
  )
    return err({ code: "FEES_OUT_OF_RANGE", message: "Fees must be 1–10% and accumulation must be 0–100%." });
  return ok(config);
}

export const vaultGross = (principal: bigint, rate: bigint) => ceilDiv(principal * SCALE, SCALE - rate);
export const vaultPrincipal = (gross: bigint, rate: bigint) => gross - ceilDiv(gross * rate, SCALE);

/** Mirrors VaultFeePolicy's integer rounding for a launch that has no vault yet. */
export function vaultFeeQuote(gross: bigint, rate: bigint, accumulationBps: bigint): IndexFeeQuote {
  const total = gross - vaultPrincipal(gross, rate);
  const min = 500_000n * SCALE,
    max = 1_000_000n * SCALE,
    proportional = rate * 10_000_000n;
  const protocol = (total * (proportional < min ? min : proportional > max ? max : proportional)) / (rate * SCALE);
  const creator = ((total - protocol) * (10_000n - accumulationBps)) / 10_000n;
  return { gross, total, protocol, creator, accumulation: total - protocol - creator };
}

/** V6 uses the same protocol and basket rounding, then partitions the ordinary non-basket pool.
 * Weights come from a validated selection or the verified allocator at the quote block. */
export function strategyFeeQuote(
  gross: bigint,
  rate: bigint,
  weights: StrategyWeights,
  finalExit = false,
): IndexFeeQuote {
  const fee = vaultFeeQuote(gross, rate, BigInt(weights[0]));
  const pool = fee.creator;
  const denominator = 10_000n - BigInt(weights[0]);
  let remainingWeight = denominator;
  let remaining = pool;
  function allocate(bps: number): bigint {
    if (bps === 0) return 0n;
    const weight = BigInt(bps);
    remainingWeight -= weight;
    const amount = remainingWeight === 0n ? remaining : (pool * weight) / denominator;
    remaining -= amount;
    return amount;
  }

  // FusionFeeAllocator.partition gives dust to the last enabled leg in this order.
  const creator = allocate(weights[1]);
  const avantis = allocate(weights[2]);
  return {
    ...fee,
    creator: creator + (finalExit ? fee.accumulation : 0n),
    accumulation: finalExit ? 0n : fee.accumulation,
    strategy: { weights: Object.freeze([...weights] as const), avantis },
  };
}

/** A sale reaches the parent after child fees; a purchase starts at the parent's gross debit. */
export function nestedVaultFees(fee: IndexFeeQuote, childTotal: bigint, deposit: boolean): Option<NestedIndexFees> {
  if (childTotal === 0n) return none();
  const combinedTotal = fee.total + childTotal;
  const grossBeforeFees = deposit ? fee.gross : fee.gross + childTotal;
  return some({
    childTotal,
    combinedTotal,
    effectiveBps: (combinedTotal * 10_000n + grossBeforeFees / 2n) / grossBeforeFees,
  });
}
