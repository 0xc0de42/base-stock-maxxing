import type { IndexedVaultDeployment } from "../../../../packages/fusion-read/src/indexDeployment";
import type { Contract, Interface, TransactionRequest } from "ethers";
import type { readVaultRoute } from "../../../../packages/fusion-read/src/vaultRoutes";
import type { Address, BlockRef } from "../live/types";
import type { requestSimulation } from "./requestSimulation";
import type { IndexQuote } from "./types";

import type { IndexClient } from "./client";
export interface QuoteContext {
  readonly client: Pick<
    IndexClient,
    | "manifest"
    | "provider"
    | "block"
    | "validate"
    | "unchanged"
    | "token"
    | "route"
    | "cost"
    | "proceeds"
    | "market"
    | "ratio"
    | "checkQuote"
  >;
  readonly indexed: IndexedVaultDeployment | undefined;
  readonly feeEnabled: boolean;
  readonly creationInterface: Interface;
  readonly creationPricing: "round-trip" | "funded";
  simulate: typeof requestSimulation;
  vault(address: Address): Contract;
  independent<T, U>(items: readonly T[], read: (item: T) => Promise<U>): Promise<U[]>;
  feeRoute(address: Address, block: BlockRef): ReturnType<typeof readVaultRoute>;
  callAt(tx: TransactionRequest, block: BlockRef): Promise<string>;
  quoteDeadline(block: BlockRef): Promise<bigint>;
  quote(value: Omit<IndexQuote, "fingerprint">): IndexQuote;
}
