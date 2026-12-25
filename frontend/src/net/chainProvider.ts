import { JsonRpcProvider } from "ethers";

/** How many chain reads the page puts in one request. `/api/rpc` accepts at most 80. */
const MAX_READS_PER_REQUEST = 50;

/**
 * The page's chain reads, through `/api/rpc` of the app at `origin`. The caller destroys the provider when it is done.
 * The chain is not fixed, so the provider asks the node for it, and no answer is reused for a later read.
 */
export function createChainProvider(origin: string): JsonRpcProvider {
  return new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
    batchMaxCount: MAX_READS_PER_REQUEST,
    cacheTimeout: -1,
  });
}
