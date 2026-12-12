import { baseFork } from "../../../packages/fusion-read/src/baseFork";

// The Base snapshot predates the local vault deployment. Its hash and number
// remain constant through restarts of the same checkpoint.
const fork = baseFork();
export const indexedFork = { number: fork.blockNumber, hash: fork.blockHash };
export const indexedForkBlock = { number: String(indexedFork.number), hash: indexedFork.hash };
