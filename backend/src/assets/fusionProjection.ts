import { formatUnits } from "ethers/utils";
import {
  assetRowSchema,
  none,
  some,
  type AssetRow,
  type AssetObservationContext,
  type ExecutionContext,
} from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../packages/fusion-read/src/types";
import { BASE_CHAIN_ID } from "../config/constants";
import { missing } from "./normalize";
import { scale, usdc, type Fraction } from "./spotBacking";

export interface Backing {
  precise?: Fraction;
  amount: bigint;
  valued: number;
  total: number;
}
/** Partial nested backing never becomes a complete NAV. Zero holdings need no price. */
export function sumBacking(values: Array<bigint | undefined>): Backing {
  return {
    amount: values.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n),
    valued: values.filter((value) => value !== undefined).length,
    total: values.length,
  };
}
export function projectFusion(input: {
  address: string;
  name: string;
  symbol: string;
  creator: string;
  supply?: bigint;
  backing: Backing;
  block: BlockRef;
  fetchedAtMs: number;
  execution: ExecutionContext;
  deploymentId: string;
  image?: AssetRow["metadata"]["image"];
}): AssetRow {
  const { backing, block, supply } = input;
  const ref = { number: String(block.number), hash: block.hash };
  const context: AssetObservationContext = {
    source: "fusion",
    fetchedAtMs: input.fetchedAtMs,
    measuredAtMs: some(block.timestamp * 1000),
    block: some(ref),
    derivation: {
      kind: "derived",
      method: "stored-route-spot-backing",
      inputs: [`${input.address}:collateral:${block.hash}`, `${input.address}:totalSupply:${block.hash}`],
    },
  };
  const amount = backing.precise ? usdc(backing.precise) : formatUnits(backing.amount, 6);
  const complete = backing.valued === backing.total;
  const available = <T>(value: T) => ({ status: "available" as const, value, context });
  return assetRowSchema.parse({
    identity: { chainId: BASE_CHAIN_ID, address: input.address },
    execution: input.execution,
    classification: "fusion-portfolio",
    metadata: {
      name: input.name,
      symbol: input.symbol,
      image: input.image ?? none(),
      creator: some({ address: input.creator, role: "creator" }),
      createdAtMs: none(),
    },
    provenance: ["fusion"],
    valuation: {
      primary:
        complete && supply !== undefined && supply > 0n
          ? available({
              amount: backing.precise
                ? usdc(scale(backing.precise, 10n ** 18n, supply))
                : formatUnits((backing.amount * 10n ** 18n) / supply, 6),
              currency: "USDC",
              basis: "nav-per-share",
              valuationMethod: "stored-route-spot-backing",
            })
          : missing("incomplete-valuation"),
      alternatives: [],
    },
    returns: {
      "1h": missing("insufficient-history"),
      "4h": missing("insufficient-history"),
      "12h": missing("insufficient-history"),
      "24h": missing("insufficient-history"),
    },
    supplyValue:
      complete && supply !== undefined
        ? available({
            amount,
            currency: "USDC",
            basis: "share-supply",
            supply: { raw: String(supply), decimals: 18, currency: { chainId: BASE_CHAIN_ID, address: input.address } },
            block: ref,
          })
        : missing("incomplete-valuation"),
    volume24h: missing(),
    holders: missing(),
    capabilities: { status: "unverified", deploymentId: input.deploymentId },
    extension: {
      kind: "fusion",
      backing:
        !backing.valued && !complete
          ? missing("incomplete-valuation")
          : available({
              amount,
              currency: "USDC",
              coverage: complete ? "complete" : "partial",
              valuedConstituents: backing.valued,
              totalConstituents: backing.total,
              block: ref,
              valuationMethod: "stored-route-spot-backing",
            }),
      backingChange7d: missing("insufficient-history"),
    },
  });
}

/** Creator earnings and recipient liabilities answer different questions.
 * A single recipient can collect both protocol and creator fees. */
export interface VaultFees {
  depositRate: number;
  withdrawalRate: number;
  accumulationBps: number;
  escrow: string;
  creatorRecipient: string;
  protocolRecipient: string;
  creatorEarnings: bigint;
  balances: ReadonlyMap<string, { credited: bigint; claimed: bigint; outstanding: bigint }>;
}
