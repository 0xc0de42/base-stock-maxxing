import assert from "node:assert/strict";
import { IndexClient } from "../../frontend/src/fusion/index/client.js";
import { addressValue, bigintValue } from "./assert-values.cts";
import type { PresetFork } from "./preset-fork.mts";
import { swapFlows } from "./preset-swaps.mts";
import { verifySettlement } from "./preset-accounting.mts";
import { receiptOf } from "./preset-journal.mts";
import type { Review } from "./preset-review.mts";
import { z } from "zod";
import { address } from "./preset-evidence.mts";
import { feeOracle } from "./vault-fee-oracle.cts";
import { cap, readJson } from "./preset-inputs.mts";
import { staticRate, staticWeights } from "./preset-review.mts";

export async function prices(fork: PresetFork, review: Review) {
  const client = new IndexClient(fork.identity.manifest, fork.rpc);
  const block = await fork.head();
  const positions = await Promise.all(review.rows.map(async ({ token, amount }) => {
    const { ratio } = await client.route(addressValue(token), block);
    const asset = fork.identity.assets.find(item => item.token === token);
    assert(asset);
    const { numerator, denominator } = ratio;
    const value = amount * denominator / numerator;
    const unitMicroUsdc = 10n ** BigInt(asset.decimals) * denominator / numerator;
    return { ...asset, ratio, amount, value, unitMicroUsdc };
  }));
  const total = positions.reduce((sum, p) => sum + p.value, 0n);
  const weights = positions.map(p => p.value * 1_000_000n / total);
  assert(weights.length === 2 && weights.every(ppm => ppm >= 499_900n && ppm <= 500_100n));
  return { block, positions, total, weights };
}

export async function economics(fork: PresetFork, directory: string, review: Review,
  mined: Awaited<ReturnType<typeof receiptOf>>, address: string) {
  const result = await verifySettlement(fork, mined, review, address);
  const { receipt } = mined;
  const buy = review.kind !== "sell";
  const { direct } = result;
  assert.equal(direct.after.cash, 0n);
  const swaps = swapFlows(receipt, fork.identity.manifest.settlementToken, buy);
  assert.equal(swaps.total, direct.gross - (buy ? direct.fee.totalFee : 0n));
  for (const row of review.rows) assert.equal(swaps.legs.find(leg => leg.token === row.token)?.amount, row.amount);
  const approvalFee = buy ? (await receiptOf(fork, directory, review.kind === "buy" ? "buy-approval" : "control-approval", true)).receipt.fee : 0n;
  const gasWei = { approval: approvalFee, execution: receipt.fee };
  const rounding = direct.amounts.map((amount, i) => {
    if (review.kind === "control") return 0n;
    const { supply, holdings } = direct.before;
    // In fractions of one raw collateral unit, denominator = pre-trade supply.
    const remainder = (amount * supply - holdings[i].collateral * review.shares) * (buy ? 1n : -1n);
    assert(remainder >= 0n && remainder < supply);
    return remainder;
  });
  return { ...result, review, swaps, gasWei, rounding };
}

type Evidence = Awaited<ReturnType<typeof economics>>;
export function summary(launch: Evidence, buy: Evidence, half: Evidence, exit: Evidence) {
  const seed = launch.direct.after, end = exit.direct.after;
  assert.equal(end.shares, 0n);
  assert.equal(seed.shares, seed.supply);
  assert.equal(end.supply, seed.supply);
  assert.equal(buy.direct.before.shares, 0n);
  assert.equal(buy.direct.shares / 2n, half.direct.shares);
  assert.equal(half.direct.after.shares, exit.direct.shares);
  assert.equal(buy.wallet.after, half.wallet.before);
  assert.equal(half.wallet.after, exit.wallet.before);
  const spent = buy.wallet.before - buy.wallet.after;
  const returned = exit.wallet.after - half.wallet.before;
  const fees = buy.direct.fee.totalFee + half.direct.fee.totalFee + exit.direct.fee.totalFee;
  const legs = seed.holdings.map(({ token, collateral }, i) => {
    const leg = (evidence: Evidence) => bigintValue(evidence.swaps.legs.find(l => l.token === token)?.usdc);
    const final = end.holdings[i].collateral;
    const dust = final - collateral;
    assert(dust >= 0n && dust <= 2n);
    return { token, collateral, final, dust, perShareDenominator: seed.supply, executionDifference: leg(buy) - leg(half) - leg(exit) };
  });
  const executionDifference = legs.reduce((sum, l) => sum + l.executionDifference, 0n);
  assert.equal(spent - returned, fees + executionDifference);
  return { vault: launch.direct.address, creatorShares: seed.supply, legs, spent, returned, difference: spent - returned, fees, executionDifference };
}


const raw = z.string().regex(/^\d+$/).transform(BigInt);
export function previousReview(directory: string, kind: "control" | "buy" | "sell", symbol: string): Review {
  const saved = z.object({
    kind: z.literal(kind), shares: raw, gross: raw, bound: raw, rate: raw, weights: z.array(raw),
    rows: z.array(z.object({ token: address, amount: raw })).length(2),
  }).parse(readJson(directory + "/" + kind + "-review.json"));
  assert.equal(saved.rate, staticRate);
  assert.deepEqual(saved.weights, staticWeights);
  const fee = feeOracle(saved.gross, staticRate, staticWeights);
  const terms = { ...saved, fee, childFee: 0n };
  if (kind === "control") {
    assert.equal(saved.bound, cap);
    const launch = z.object({ name: z.string().min(1), symbol: z.literal(symbol) }).parse(readJson(directory + "/control-review.json"));
    return { ...terms, kind, inline: true, ...launch };
  }
  if (kind === "sell") assert.equal(saved.bound, (saved.gross - fee.totalFee) * 9900n / 10_000n);
  return { ...terms, kind, directOnly: true };
}
