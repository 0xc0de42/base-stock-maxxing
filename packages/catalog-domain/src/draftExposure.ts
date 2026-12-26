import { err, ok, type AssetRow, type BlockReference } from "@fusion/catalog-contracts";
import { integer, scale, usdc, valueVault, type Fraction, type VaultSpot } from "./spotBacking";

export type DraftPosition = { kind: "child" | "token"; address: string; quantity: bigint };
const key = (address: string) => address.toLowerCase();

// The contract supplies decimal USDC. Keep fractional base units through aggregation.
function toBaseUnits(amount: string): Fraction {
  const [whole, fraction = ""] = amount.split(".");
  return scale(integer(BigInt(whole + fraction)), 1_000_000n, 10n ** BigInt(fraction.length));
}

/** Spot estimate at the pre-issue NAV. A new issue can exceed the outstanding supply.
 * Never use the swap cost as a missing price or include escrowed fees in backing. */
export function projectDraftExposure(positions: DraftPosition[], rows: readonly AssetRow[], block: BlockReference,
  factory: string) {
  const children = new Map<string, VaultSpot>();
  const marks = new Map<string, Fraction>();
  const invalid = () => err({ code: "INVALID_DRAFT" as const });
  if (!positions.length || positions.length > 10 || positions.some(p => p.quantity <= 0n) ||
    new Set(positions.map(p => key(p.address))).size !== positions.length) return invalid();
  for (const row of rows) {
    const ext = row.extension;
    if (ext.kind !== "fusion" || ext.factory?.toLowerCase() !== key(factory) || row.identity.chainId !== 8453)
      return err({ code: "WRONG_DEPLOYMENT" as const });
    const basket = ext.basket;
    if (!basket) continue;
    if (basket.block.number !== block.number || basket.block.hash !== block.hash)
      return err({ code: "STALE_SNAPSHOT" as const });
    const assets: VaultSpot["positions"] = [];
    for (const holding of basket.holdings) {
      if (holding.kind === "child") continue;
      const quantity = holding.quantity.kind === "some" ? BigInt(holding.quantity.value) : undefined;
      const amount = holding.valueUsdc;
      const value = amount.kind === "some" ? toBaseUnits(amount.value) : undefined;
      if (value && quantity && holding.kind === "token" && !marks.has(key(holding.address)))
        marks.set(key(holding.address), scale(value, 1n, quantity));
      assets.push({ kind: holding.kind, address: holding.address, quantity, value });
    }
    if (basket.composition === "standard") children.set(key(row.identity.address), {
      name: row.metadata.name, address: row.identity.address, depth: 0, legs: basket.executionLegs,
      positions: assets, supply: basket.supply.kind === "some" ? BigInt(basket.supply.value) : undefined,
    });
  }
  let legs = 0, depth = 0;
  const direct: VaultSpot["positions"] = [];
  for (const p of positions) {
    if (p.kind === "child") {
      const child = children.get(key(p.address));
      if (!child) return err({ code: "MISSING_LEAF" as const });
      legs += child.legs;
      depth = 1;
      direct.push(p);
    } else {
      const mark = marks.get(key(p.address));
      legs++;
      direct.push({ ...p, value: mark && scale(mark, p.quantity, 1n) });
    }
  }
  const projected = valueVault({ name: "Draft", address: "", positions: direct, legs, depth }, children, block, "draft");
  if (!projected.basket) return invalid();
  const { holdings, exposure } = projected.basket;
  return ok({ basis: "draft-spot" as const, block, holdings, exposure, subtotalUsdc: usdc(projected.total),
    coverage: projected.valued === positions.length ? "complete" as const : "partial" as const });
}
