import { formatUnits } from "ethers/utils";
import { none, some, type BasketSnapshot, type BlockReference } from "@fusion/catalog-contracts";

export interface Fraction { n: bigint; d: bigint }
export const integer = (n: bigint): Fraction => ({ n, d: 1n });
export const scale = (x: Fraction, n: bigint, d: bigint): Fraction => ({ n: x.n * n, d: x.d * d });
function add(x: Fraction, y: Fraction): Fraction {
  let a = x.d, b = y.d;
  while (b) [a, b] = [b, a % b];
  return { n: x.n * (y.d / a) + y.n * (x.d / a), d: x.d * (y.d / a) };
}
export function sum(values: Fraction[]) { return values.reduce(add, integer(0n)); }
// Keep 18 fractional digits in transport, including for fractional USDC base units.
export function decimal(x: Fraction) { return formatUnits(x.n * 10n ** 18n / x.d, 18); }
export const usdc = (x: Fraction) => decimal(scale(x, 1n, 1000000n));
const money = (x?: Fraction) => x ? some(usdc(x)) : none<string>();

type Position = { address: string; quantity?: bigint } & (
  { kind: "child" } | { kind: "token" | "cash"; value?: Fraction }
);
export interface VaultSpot {
  address: string; name: string; supply?: bigint; positions: Position[];
  depth: number; legs: number;
}
const direct = (v: VaultSpot) => v.positions.filter(p => p.kind !== "cash");
const leaf = (v: VaultSpot) => v.depth === 0 && v.positions.every(p => p.kind !== "child") && v.legs === direct(v).length;

/** Only tracked collateral contributes. The caller supplies one factory at one canonical block. */
export function valueVault(vault: VaultSpot, registry: ReadonlyMap<string, VaultSpot>, block: BlockReference,
  basis: "current" | "draft" = "current") {
  type Source = { address: string; kind: "cash" | "token"; via?: string; value?: Fraction };
  const groups = new Map<string, Source[]>();
  const group = (s: Source) => {
    const key = s.kind + s.address.toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  };
  let legs = 0, depth = 0;
  const values = vault.positions.map(p => {
    if (p.kind !== "child") {
      if (p.kind === "token") legs++;
      group({ kind: p.kind, address: p.address, value: p.value });
      return p.value;
    }
    depth = 1;
    const child = registry.get(p.address.toLowerCase());
    if (!child || !leaf(child)) { legs = Infinity; return; }
    legs += child.legs;
    const shares = p.quantity, supply = child.supply;
    const parts = child.positions.map(asset => {
      if (asset.kind === "child") return;
      const value = supply && shares !== undefined && (basis === "draft" || shares <= supply) && asset.value
        ? scale(asset.value, shares, supply) : undefined;
      group({ address: asset.address, kind: asset.kind, via: child.address, value });
      return value;
    });
    return parts.every(x => x !== undefined) ? sum(parts) : undefined;
  });
  const valid = depth === vault.depth && legs === vault.legs && legs <= 20 && legs > 0;
  const known = values.filter(x => x !== undefined);
  const total = sum(known);
  const percent = (x?: Fraction) => x && total.n && known.length === values.length
    ? some(decimal(scale(x, 100n * total.d, total.n))) : none<string>();
  const basket: BasketSnapshot = {
    block, executionLegs: vault.legs, composition: depth ? "nested" : "standard", parents: [],
    supply: vault.supply === undefined ? none() : some(String(vault.supply)),
    holdings: vault.positions.map((p, i) => ({
      kind: p.kind, address: p.address, quantity: p.quantity === undefined ? none() : some(String(p.quantity)),
      targetBps: none(), currentPercent: percent(values[i]), valueUsdc: money(values[i]),
    })),
    exposure: [...groups.values()].map(sources => {
      const contributions = sources.map(s => s.value);
      const value = contributions.every(x => x !== undefined) ? sum(contributions) : undefined;
      return { address: sources[0].address, kind: sources[0].kind, chainId: 8453,
        valueUsdc: money(value), currentPercent: percent(value),
        sources: sources.map(s => ({ via: s.via ? some(s.via) : none(), valueUsdc: money(s.value), percentagePoints: percent(s.value) })) };
    }),
  };
  return { basket: valid ? basket : undefined, total, valued: known.length,
    direct: sum(vault.positions.flatMap(p => p.kind !== "child" && p.value ? [p.value] : [])) };
}
