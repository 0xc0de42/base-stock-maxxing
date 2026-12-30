import { assetRowSchema, some, type AssetRow } from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID } from "../config/constants";
import { projectFusion } from "./fusionProjection";
import { missing } from "./normalize";
import { integer, scale, usdc, type Fraction } from "./spotBacking";

/** Native primary value is traded spot; backing NAV remains an explicitly different observation. */
export function projectNative(
  input: Parameters<typeof projectFusion>[0] & { spot: bigint | Fraction | undefined; totalSupply: bigint },
): AssetRow {
  // Spot is raw USDC per whole share. Retain a fractional base unit until transport
  // formatting; total supply must never multiply an already-rounded token price.
  const spot = typeof input.spot === "bigint" ? integer(input.spot) : input.spot;
  const row = projectFusion({
      ...input,
      backing: { ...input.backing, precise: input.backing.precise ?? integer(input.backing.amount) },
    }),
    nav = row.valuation.primary;
  const backingMethod = "native-registered-and-stored-route-backing";
  if (nav.status === "available" || nav.status === "stale") {
    nav.value.valuationMethod = backingMethod;
    if (nav.context.derivation.kind === "derived") nav.context.derivation.method = backingMethod;
  }
  if (
    row.extension.kind === "fusion" &&
    (row.extension.backing.status === "available" || row.extension.backing.status === "stale")
  ) {
    row.extension.backing.value.valuationMethod = backingMethod;
    if (row.extension.backing.context.derivation.kind === "derived")
      row.extension.backing.context.derivation.method = backingMethod;
  }
  const context = {
    source: "fusion" as const,
    fetchedAtMs: input.fetchedAtMs,
    measuredAtMs: some(input.block.timestamp * 1000),
    block: some({ number: String(input.block.number), hash: input.block.hash }),
    derivation: {
      kind: "derived" as const,
      method: "native-pool-spot",
      inputs: [`${input.address}:pool:${input.block.hash}`],
    },
  };
  row.valuation = {
    primary:
      spot === undefined
        ? missing("not-reported")
        : {
            status: "available",
            context,
            value: { amount: usdc(spot), currency: "USDC", basis: "market-price", valuationMethod: "native-pool-spot" },
          },
    alternatives: [nav],
  };
  row.supplyValue =
    spot === undefined
      ? missing("not-reported")
      : {
          status: "available",
          context,
          value: {
            amount: usdc(scale(spot, input.totalSupply, 10n ** 18n)),
            currency: "USDC",
            basis: "total-supply",
            supply: {
              raw: String(input.totalSupply),
              decimals: 18,
              currency: { chainId: BASE_CHAIN_ID, address: input.address },
            },
            block: { number: String(input.block.number), hash: input.block.hash },
          },
        };
  return assetRowSchema.parse(row);
}
