import assert from "node:assert/strict";
import type { BlockRef } from "../../frontend/src/fusion/live/types";
export function blockRef(
  block: { number: number; hash: string | null; timestamp: number } | null,
): BlockRef {
  assert(block && block.hash, "Expected a mined block with a hash");
  return { number: block.number, hash: block.hash, timestamp: block.timestamp };
}
