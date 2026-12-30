import { parseUnits } from "ethers/utils";
import { ok, type AssetRow, type Result } from "@fusion/catalog-contracts";
import {
  type Probe,
  type ProbeFailure,
  type Admission,
  probeCandidate,
} from "../../../packages/indexer/reader/review/child.js";
import { sameAddress } from "../../../packages/fusion-read/src/readAddress";
import { BASE_USDC } from "../../../packages/fusion-read/src/routeQuotes";
export type { Admission } from "../../../packages/indexer/reader/review/child.js";

/** Discarded launch, deposit and sale in one eth_call. Never register routes during discovery. */
export async function probeChild(
  row: AssetRow,
  { manifest, provider, block, count, signal }: Probe,
): Promise<Result<Admission, ProbeFailure>> {
  const ext = row.extension;
  if (
    ext.kind !== "fusion" ||
    !ext.factory ||
    !sameAddress(ext.factory, manifest.contracts.factory) ||
    ext.basket?.composition !== "standard" ||
    ext.basket.supply.kind !== "some" ||
    !sameAddress(BASE_USDC, manifest.settlementToken)
  )
    return ok("unknown");
  const tvl =
    ext.backing.status === "available" && ext.backing.value.coverage === "complete"
      ? parseUnits(ext.backing.value.amount, 18)
      : 0n;
  return probeCandidate(
    {
      address: row.identity.address,
      supply: BigInt(ext.basket.supply.value),
      tokens: ext.basket.holdings.filter((h) => h.kind === "token").map((h) => h.address),
      tvl,
    },
    { manifest, provider, block, count, signal },
  );
}
