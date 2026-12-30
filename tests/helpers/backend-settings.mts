import assert from "node:assert/strict";
import defaults from "../../contracts/config/base-fork.json" with { type: "json" };
import { parseBasePin, type BasePin } from "../../packages/fusion-read/src/baseFork.ts";

const { upstreamChainId: chainId, blockNumber, blockHash } = defaults;
const parsed = parseBasePin({ chainId, blockNumber, blockHash });
assert(parsed.kind === "ok");
/** The repository's fork pin used by deployment and reader fixtures. */
export const basePin: BasePin = parsed.value;
