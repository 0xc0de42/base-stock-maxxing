import type { ExecutionContext } from "@fusion/catalog-contracts";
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

/**
 * `store` checks readiness for one request and stops with it. `catalog` runs the
 * long reads on a separate pool and stops with the application: a bootstrap can
 * reply before they finish, and hydration then delivers their result.
 */
export interface CatalogContext extends IndexedContext {
  readonly catalog: Store;
}

export interface IndexedFeatures {
  assets(context: CatalogContext, operation: "catalog" | "load" | "trending", request: Request): Promise<Response>;
  nested(
    context: CatalogContext,
    operation: "catalog" | "simulate",
    input: unknown,
  ): Promise<{ status: number; body: unknown }>;
}

/** Use the public deployment origin, keeping the reader's private instance ID internal. */
export function indexedExecution({ fork }: Pick<IndexedContext, "fork">): ExecutionContext {
  return {
    kind: "fork",
    chainId: fork.chainId,
    sourceChainId: 8453,
    instanceId: fork.factory + ":" + fork.deploymentHash,
    forkBlock: { number: String(fork.pinNumber), hash: fork.pinHash },
  };
}
