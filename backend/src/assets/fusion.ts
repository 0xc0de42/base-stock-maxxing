import type { AssetRow, ExecutionContext } from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../packages/fusion-read/src/types";
import type { VaultFees } from "./fusionProjection";
import type { RegistrationPositions } from "./registry";
import type { Fraction } from "./spotBacking";
export { projectFusion, sumBacking, type Backing } from "./fusionProjection";

export interface FusionCollection {
  vaultFees?: ReadonlyMap<string, VaultFees>;
  platformVolume24hUsdc?: string;
  valuations?: ReadonlyMap<string, Fraction>;
  directBacking?: Fraction;
  checkpoint?: BlockRef;
  registrationPositions?: RegistrationPositions;
  rows: AssetRow[];
  execution: ExecutionContext;
  enumeration: "complete" | "partial";
  fetchedAtMs: number;
}
