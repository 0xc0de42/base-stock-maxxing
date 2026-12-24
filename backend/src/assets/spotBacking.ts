import { decimal } from "../../../packages/catalog-domain/src/spotBacking";
import { none, some, type BasketSnapshot } from "@fusion/catalog-contracts";
export {
  integer,
  scale,
  sum,
  usdc,
  valueVault,
  type Fraction,
  type VaultSpot,
} from "../../../packages/catalog-domain/src/spotBacking";

export function linkParents(registry: Map<string, { name: string; basket: BasketSnapshot }>) {
  for (const [address, { name, basket }] of registry) {
    for (const holding of basket.holdings) {
      if (holding.kind !== "child" || holding.quantity.kind === "none") continue;
      const shares = BigInt(holding.quantity.value);
      const child = registry.get(holding.address.toLowerCase())?.basket;
      if (!shares || !child) continue;
      const supply = child.supply.kind === "some" ? BigInt(child.supply.value) : 0n;
      child.parents.push({
        address,
        name,
        shares: String(shares),
        ownershipPercent: supply >= shares ? some(decimal({ n: shares * 100n, d: supply })) : none(),
      });
    }
  }
}
