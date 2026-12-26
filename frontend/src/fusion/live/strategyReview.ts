import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, ZeroAddress, type AbstractProvider } from "ethers";
import type { StrategyDeployment } from "../../../../packages/fusion-read/src/indexDeployment";
import { ALLOCATOR_ABI } from "../index/abi";
import { strategyFeeQuote } from "../index/feePolicy";
import type { IndexFeeQuote, IndexQuote, StrategyWeights } from "../index/types";
import type { Checked, ReceiptFailure } from "./receiptFailure";
import type { Address, BlockRef } from "./types";
import { asAddress, hashValue, sameAddress, type InputFailure } from "./units";

export function validWeights(value: unknown): value is StrategyWeights {
  return (
    Array.isArray(value) &&
    value.length === 5 &&
    value[3] === 0 &&
    value[4] === 0 &&
    Array.from(value).every((bps) => Number.isInteger(bps) && bps >= 0 && bps <= 10_000) &&
    value.reduce((sum, bps) => sum + bps, 0) === 10_000
  );
}

/** Calldata commits the limits. These additional terms let a reload verify the exact reviewed economics. */
export interface StrategyReview {
  kind: "create" | "deposit" | "redeem";
  target: Address;
  maxUsdc: bigint;
  /** The split of the version 6 allocator. Absent for the plain vault, which has none. */
  weights?: StrategyWeights;
  gross: bigint;
  shares: bigint;
  childTotal: bigint;
  assetsHash: string;
  feesHash: string;
  quoteBlock: BlockRef;
  /** Absent only for records persisted before per-vault verification. */
  settlement?: { version: 1; hash: string };
}

export function childCommitment({
  vault,
  shares,
  cash,
  fees,
  assets,
  amounts,
}: {
  vault: Address;
  shares: bigint;
  cash: bigint;
  fees: IndexFeeQuote;
  assets: Address[];
  amounts: bigint[];
}): string {
  return hashValue([vault.toLowerCase(), shares, cash, fees, assets.map((asset) => asset.toLowerCase()), amounts]);
}

/** The terms to sign and to verify afterwards. A quote without a complete fee review must not reach the wallet. */
export function strategyReview(
  q: IndexQuote,
  version: 5 | 6,
): Result<StrategyReview, InputFailure<"REVIEW_INCOMPLETE">> {
  if (
    q.kind === "redeemInKind" ||
    !q.fees ||
    (version === 6 ? !q.fees.strategy || !validWeights(q.fees.strategy.weights) : q.fees.strategy !== undefined) ||
    !q.binding.scope ||
    !q.binding.manifestHash
  )
    return err({ code: "REVIEW_INCOMPLETE", message: "Missing strategy fee review. Prepare the quote again." });
  return ok({
    kind: q.kind,
    target: q.to,
    maxUsdc: q.maxUsdc,
    ...(q.fees.strategy && { weights: q.fees.strategy.weights }),
    gross: q.fees.gross,
    shares: q.shares,
    childTotal: q.nestedFees?.childTotal ?? 0n,
    feesHash: hashValue(q.fees),
    quoteBlock: q.binding.block,
    ...(q.settlement && {
      settlement: {
        version: 1 as const,
        hash: hashValue([
          q.settlement.cash,
          q.settlement.children.map((child) =>
            childCommitment({
              vault: child.vault,
              shares: child.shares,
              cash: child.cash,
              fees: child.fees,
              assets: child.rows.map((row) => row.token.address),
              amounts: child.rows.map((row) => row.amount),
            }),
          ),
        ]),
      },
    }),
    assetsHash: hashValue([q.rows.map((row) => row.token.address.toLowerCase()), q.rows.map((row) => row.amount)]),
  });
}

export interface StrategyAllocator {
  allocator: Contract;
  target: Address;
  weights: StrategyWeights;
  routeConfigHash: string;
}

export async function readStrategyAllocator({
  provider,
  manifest,
  address,
  vault,
  blockNumber,
}: {
  provider: AbstractProvider;
  manifest: StrategyDeployment;
  address: Address;
  vault: Contract;
  blockNumber: number;
}): Promise<Checked<StrategyAllocator>> {
  const at = { blockTag: blockNumber };
  const target = asAddress(await vault.allocator(at));
  if (target === ZeroAddress) return err({ code: "ALLOCATOR_MISMATCH", message: "Missing vault allocator." });
  const allocator = new Contract(target, ALLOCATOR_ABI, provider);
  const [owner, settlement, routeHash, weights] = await Promise.all([
    allocator.vault(at),
    allocator.settlement(at),
    allocator.routeConfigHash(at),
    Promise.all([0, 1, 2, 3, 4].map(async (index) => Number(await allocator.weights(index, at)))),
  ]);
  if (
    !sameAddress(owner, address) ||
    !sameAddress(settlement, manifest.settlementToken) ||
    routeHash !== manifest.routeConfigHash ||
    !validWeights(weights)
  )
    return err({ code: "ALLOCATOR_MISMATCH", message: "Vault allocator configuration mismatch." });
  return ok({ allocator, target, weights, routeConfigHash: manifest.routeConfigHash });
}

export async function previewStrategyFees({
  provider,
  manifest,
  address,
  vault,
  blockNumber,
  gross,
  deposit,
  shares,
  finalExit,
  config,
}: {
  provider: AbstractProvider;
  manifest: StrategyDeployment;
  address: Address;
  vault: Contract;
  blockNumber: number;
  gross: bigint;
  deposit: boolean;
  shares: bigint;
  finalExit: boolean;
  config: { depositRate: bigint; withdrawalRate: bigint; accumulationBps: bigint };
}): Promise<Result<IndexFeeQuote, ReceiptFailure | InputFailure<"FEE_PREVIEW_MISMATCH">>> {
  const [allocator, [fee, amounts]] = await Promise.all([
    readStrategyAllocator({ provider, manifest, address, vault, blockNumber }),
    vault.previewAllocation(gross, deposit, shares, { blockTag: blockNumber }),
  ]);
  if (allocator.kind === "error") return allocator;
  const { weights } = allocator.value;
  const expected = strategyFeeQuote(gross, deposit ? config.depositRate : config.withdrawalRate, weights, finalExit);
  const legs = expected.strategy;
  if (
    !legs ||
    config.accumulationBps !== BigInt(weights[0]) ||
    fee.totalFee !== expected.total ||
    fee.protocolFee !== expected.protocol ||
    fee.creatorFee !== expected.creator ||
    fee.accumulationFee !== expected.accumulation ||
    amounts[0] !== legs.avantis ||
    amounts[1] !== 0n ||
    amounts[2] !== 0n
  )
    return err({
      code: "FEE_PREVIEW_MISMATCH",
      message: "Strategy fee preview differs from the vault allocation.",
    });
  return ok(expected);
}
