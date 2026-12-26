import { err, ok, type NestedAction, type NestedSimulation, type Result } from "@fusion/catalog-contracts";
import { keccak256 } from "ethers";
import { sameAddress } from "../live/units";
import { BASE_POOL_MANAGER } from "../live/valuation";
import { vaultGross, vaultPrincipal } from "./feePolicy";
import type { IndexFeeQuote, IndexQuote, IndexRoute } from "./types";

type Invocation = NestedSimulation["parent"];
export type OrderedCall = { action: NestedAction; data: string };
type Failure = { code: "INCOMPLETE" };
const invalid = () => err<Failure>({ code: "INCOMPLETE" });

/** Both exact-output recursive buys and exact-input sales touch the asset-side pool first. */
function hops(route: IndexRoute): string[] {
  switch (route.kind) {
    case "index":
      return [];
    case "aerodrome":
      return ["aero:" + route.pool.toLowerCase()];
    case "v3":
      return route.fees
        .map((fee, i) => {
          const pair = route.tokens
            .slice(i, i + 2)
            .map((s) => s.toLowerCase())
            .sort();
          return ["v3", "0x33128a8fc17869897dce68ed026d694621f6fdfd", ...pair, fee].join(":");
        })
        .reverse();
    case "v4":
      return route.pools
        .map((p) =>
          ["v4", BASE_POOL_MANAGER, p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks].join(":").toLowerCase(),
        )
        .reverse();
  }
}

export function checkEnvelope(proof: NestedSimulation, call: OrderedCall, factory: string): Result<void, Failure> {
  const a = call.action,
    limit = BigInt(a.limit),
    p = proof.parent;
  const target = a.kind === "create" ? factory : a.vault;
  if (
    !sameAddress(proof.factory, factory) ||
    !sameAddress(proof.target, target) ||
    !sameAddress(p.holder, a.sender) ||
    proof.calldataHash !== keccak256(call.data) ||
    (a.kind === "create"
      ? BigInt(p.shares) !== BigInt(p.net) * 10n ** 12n
      : !sameAddress(p.vault, a.vault) || p.shares !== a.shares)
  )
    return invalid();
  if (a.kind === "redeem") {
    if (
      proof.funding !== "shares" ||
      BigInt(proof.shareBalance) < BigInt(a.shares) ||
      BigInt(p.net) < limit ||
      p.refund !== "0"
    )
      return invalid();
  } else if (
    BigInt(proof.usdcBalance) < limit ||
    BigInt(p.gross) + BigInt(p.refund) !== limit ||
    proof.funding !== (BigInt(proof.allowance) >= limit ? "approved" : "simulated-approval")
  )
    return invalid();
  return ok(undefined);
}

export function checkInvocation({
  value,
  rows,
  cash,
  fees,
  depositRate,
  settlement,
  buy,
  children = [],
  cap = 0n,
}: {
  value: Invocation;
  rows: IndexQuote["rows"];
  cash: bigint;
  fees: IndexFeeQuote;
  depositRate: bigint;
  settlement: string;
  buy: boolean;
  children?: Invocation[];
  cap?: bigint;
}): Result<void, Failure> {
  if (
    value.legs.length !== rows.length ||
    BigInt(value.cash) !== cash ||
    BigInt(value.gross) !== fees.gross ||
    BigInt(value.net) !== fees.gross - fees.total ||
    BigInt(value.totalFee) !== fees.total ||
    BigInt(value.protocol) !== fees.protocol ||
    BigInt(value.basket) !== fees.accumulation ||
    BigInt(value.creatorFee) !== fees.creator ||
    // Absent on both sides for the plain vault. An amount on one side only is a mismatch.
    value.avantis !== fees.strategy?.avantis.toString() ||
    (buy && vaultGross(BigInt(value.net), depositRate) !== fees.gross)
  )
    return invalid();
  let principal = cash,
    childIndex = 0;
  for (const [i, row] of rows.entries()) {
    const leg = value.legs[i],
      cost = BigInt(leg.usdc);
    if (
      !sameAddress(leg.asset, row.token.address) ||
      BigInt(leg.amount) !== row.amount ||
      (buy && (!row.amount || !cost))
    )
      return invalid();
    if (!row.amount || sameAddress(leg.asset, settlement)) {
      if (leg.pools.length || cost !== row.amount) return invalid();
    } else if (row.route.kind === "index") {
      const child = children[childIndex++];
      if (
        !child ||
        leg.pools.length ||
        !sameAddress(child.vault, leg.asset) ||
        !sameAddress(child.holder, value.vault) ||
        child.shares !== leg.amount ||
        leg.usdc !== (buy ? child.gross : child.net) ||
        BigInt(child.refund) !== (buy ? vaultPrincipal(cap, depositRate) - principal - cost : 0n)
      )
        return invalid();
    } else {
      // A hook may swap again on the same pool. Commit the complete sequence, including repetitions.
      const path = leg.pools.filter((key, j) => !j || key !== leg.pools[j - 1]);
      if (JSON.stringify(path) !== JSON.stringify(hops(row.route))) return invalid();
    }
    principal += cost;
  }
  return childIndex === children.length && principal === BigInt(buy ? value.net : value.gross)
    ? ok(undefined)
    : invalid();
}
