import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import type { IndexedContext } from "../../../backend/src/indexing/features.js";
import { shareOverlapping } from "../../../backend/src/indexing/overlap.js";
import { publicRuntime } from "../../../packages/fusion-read/src/publicRuntime.js";
import { requireOk } from "../../../scripts/indexer/local.mjs";

const hex = (n: number, bytes = 32): `0x${string}` => `0x${n.toString(16).padStart(bytes * 2, "0")}`;
const [factory, executor, implementation, preview] = [1, 2, 3, 4].map((n) => hex(n, 20));
const scope = { scopeId: "dev:overlap", generationId: "g1" };
const runtime = requireOk(
  publicRuntime(
    { chainId: 8453, blockNumber: 500, blockHash: hex(500) },
    {
      schemaVersion: 1,
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      routePolicyVersion: 2,
      chainId: 31337,
      settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      contracts: { factory, executor, implementation },
      preview,
      deploymentBlock: 501,
    },
  ),
);

/** Each call has its own store and signal, like a separate request. The pool never connects. */
function context(block: number): IndexedContext {
  return {
    store: { ...scope, pool: new Pool(), signal: new AbortController().signal },
    runtime,
    manifestHash: hex(8),
    blockNumber: block,
    blockHash: hex(block),
    blockTimestamp: 1000,
    fork: {
      ...scope,
      factory,
      executor,
      chainId: 31337,
      profile: "dev",
      policy: 2,
      pinNumber: 500,
      pinHash: hex(500),
      instanceId: hex(10),
      deploymentHash: hex(501),
      headHash: hex(block),
      runtimeGeneration: runtime.generation,
    },
  };
}

test("overlapping requests share a read only at the same verified checkpoint", async () => {
  const gates: PromiseWithResolvers<string>[] = [];
  const read = shareOverlapping(() => {
    const gate = Promise.withResolvers<string>();
    gates.push(gate);
    return gate.promise;
  });
  const first = read(context(501));
  const second = read(context(501));
  const other = read(context(502));
  const replaced = read({ ...context(501), blockHash: hex(999) });
  assert.equal(gates.length, 3);
  for (const [index, gate] of gates.entries()) gate.resolve("read " + index);
  assert.deepEqual(await Promise.all([first, second, other, replaced]), ["read 0", "read 0", "read 1", "read 2"]);
});

test("a settled read is never reused, whether it succeeded or failed", async () => {
  let reads = 0;
  const read = shareOverlapping(async () => {
    reads++;
    if (reads === 2) throw new Error("defect");
    return reads;
  });
  assert.equal(await read(context(501)), 1);
  await assert.rejects(read(context(501)), /defect/);
  assert.equal(await read(context(501)), 3);
});
