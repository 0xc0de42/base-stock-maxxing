import type { ForkProfile } from "../../../packages/catalog-contracts/src/fork-operations.js";
import type { PublicRuntime } from "../../../packages/fusion-read/src/publicRuntime.js";
import type { Store } from "./database.js";

/** A request-scoped, verified checkpoint. A multi-step review must recheck it before returning success. */
export interface IndexedContext {
  readonly store: Store;
  readonly runtime: PublicRuntime;
  readonly fork: ForkProfile;
  readonly manifestHash: string;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly blockTimestamp: number;
}

export interface IndexedFeatures {
  assets(context: IndexedContext, operation: "catalog" | "load" | "trending", request: Request): Promise<Response>;
  nested(
    context: IndexedContext,
    operation: "catalog" | "simulate",
    input: unknown,
  ): Promise<{ status: number; body: unknown }>;
}
