import { err, ok } from "@fusion/catalog-contracts";
import { Interface } from "ethers";
import { INDEX_VAULT_ABI } from "./abi";
import { nestedVaultFees } from "./feePolicy";
import type { IndexQuote } from "./types";

const vault = new Interface(INDEX_VAULT_ABI);
const incomplete = () => err({ code: "INCOMPLETE_REVIEW" as const });

/** Display projection only. Keep the original quote for all signing and recovery checks. */
export function basketReview(quote: IndexQuote) {
  const { kind, fees, settlement, slippageBps, shares, fingerprint, binding, rows } = quote;
  if (kind === "redeemInKind" || !fees || !settlement || slippageBps === undefined || fees.gross <= 0n)
    return incomplete();
  const { children, ordered } = settlement;
  const active = rows.filter((row) => row.route.kind === "index" && row.amount > 0n);
  if (
    active.length !== children.length ||
    children.some(
      (child, i) =>
        child.shares !== active[i].amount || child.vault.toLowerCase() !== active[i].token.address.toLowerCase(),
    )
  )
    return incomplete();
  const childTotal = children.reduce((total, child) => total + child.fees.total, 0n);
  const nested = nestedVaultFees(fees, childTotal, kind !== "redeem");
  const combined = nested.kind === "some" ? nested.value : undefined;
  if (
    combined?.childTotal !== quote.nestedFees?.childTotal ||
    combined?.combinedTotal !== quote.nestedFees?.combinedTotal ||
    combined?.effectiveBps !== quote.nestedFees?.effectiveBps
  )
    return incomplete();
  if (
    ordered &&
    (ordered.parent.totalFee !== String(fees.total) ||
      ordered.children.length !== children.length ||
      ordered.children.some(
        (call, i) =>
          call.vault.toLowerCase() !== children[i].vault.toLowerCase() ||
          call.totalFee !== String(children[i].fees.total),
      ))
  )
    return incomplete();

  const terms = {
    fingerprint,
    binding,
    shares,
    slippageBps,
    parent: fees,
    rows,
    children,
    combinedUsdc: combined?.combinedTotal ?? fees.total,
    effectiveBps: combined?.effectiveBps ?? (fees.total * 10_000n + fees.gross / 2n) / fees.gross,
  };
  if (kind === "redeem") {
    const netUsdc = fees.gross - fees.total;
    if (netUsdc !== quote.estimatedUsdc) return incomplete();
    // Read the signed minimum directly. Never recompute it from a rounded display amount.
    let minimumUsdc: unknown;
    try {
      const args = vault.decodeFunctionData("redeemQuote", quote.data);
      if (args[0] !== shares || args[2] !== binding.deadline) return incomplete();
      minimumUsdc = args[1]; // expected: Undecodable sale terms cannot authorize the reviewed minimum.
    } catch {
      return incomplete();
    }
    if (typeof minimumUsdc !== "bigint" || minimumUsdc <= 0n || minimumUsdc > netUsdc) return incomplete();
    return ok({ ...terms, kind, netUsdc, minimumUsdc } as const);
  }
  const capUsdc = quote.maxUsdc;
  if (fees.gross > capUsdc) return incomplete();
  return ok({ ...terms, kind, capUsdc, spendUsdc: fees.gross, refundUsdc: capUsdc - fees.gross } as const);
}
