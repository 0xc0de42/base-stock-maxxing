import fixtures from "../../../tests/unit/catalog/fixtures/clanker-logs.json" with { type: "json" };
import { encodeAbiParameters } from "viem";
import { blockHash, contractAddress } from "../src/sources.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionResult, isHex, multicall3Abi, toHex, type Hex } from "viem";
import { z } from "zod";
import { parseReaderConfig } from "../reader/manifest.js";
import { observations } from "../reader/multicall.js";
import { queries, stockRoutes, type ObservationQuery } from "../reader/observations.js";
import { multicall3, verification, type Fetcher } from "../reader/verification.js";

const hash = (n: number) => toHex(n, { size: 32 });
const address = (n: number) => toHex(n, { size: 20 });
const source = {
  issuanceModel: "clanker-vault",
  chainId: 31337,
  deploymentBlock: 15,
  executionVersion: 5,
  routePolicyVersion: 1,
  contracts: { factory: address(2), implementation: address(3), executor: address(4) },
  codeHashes: { factory: hash(5), implementation: hash(6), executor: hash(7) },
  settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  anchorHash: hash(8),
};
const fork = {
  profile: "dev",
  pin: { blockNumber: 10, blockHash: hash(9), instance: hash(10) },
  sources: [source],
  multicallCodeHash: hash(11),
  settlementCodeHash: hash(12),
  runtimeGeneration: "a".repeat(64),
};
const environment = {
  CHAIN_SCOPE_ID: "dev:31337",
  INDEX_GENERATION_ID: "g1",
  EXPECTED_CHAIN_ID: "31337",
  CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
  FUSION_VALUATION_INTERVAL_MS: "15000",
  DATABASE_URL: "postgresql://chain_reader:secret@postgres:5432/reader",
  CHAIN_READER_MANIFEST: JSON.stringify(fork),
};
const parsed = parseReaderConfig(environment);
assert.equal(parsed.kind, "ok");
const config = parsed.value;
const head = { number: 20n, hash: hash(13), timestamp: 100n };
const request = z.object({ method: z.string(), id: z.number(), params: z.array(z.unknown()).default([]) });
const aggregate = { abi: multicall3Abi, functionName: "aggregate3" } as const;
const success = (value: bigint) => ({ success: true, returnData: toHex(value, { size: 32 }) });
const stocks = [address(23), address(24), address(25)];
const routes: ObservationQuery[] = stocks.map((asset) => ({ method: "assetKind", asset }));
type Entry = { success: boolean; returnData: Hex };

function responder(entries: (count: number) => Entry[] | Response, chain = 31337n): Fetcher {
  return async (_input, init) => {
    const { id, params, method } = request.parse(JSON.parse(String(init?.body)));
    assert.equal(method, "eth_call");
    assert.deepEqual(params[1], { blockHash: head.hash, requireCanonical: true });
    const tx = z
      .strictObject({
        to: z.literal(multicall3),
        gas: z.literal(toHex(4_000_000)),
        data: z.custom<Hex>((value) => isHex(value)),
      })
      .parse(params[0]);
    assert.ok(tx.data.length <= 2 + 2 * 12288);
    const decoded = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    assert.equal(decoded.functionName, "aggregate3");
    const [calls] = decoded.args;
    const [chainId, ...reads] = calls;
    assert.deepEqual(
      { ...chainId, target: chainId.target.toLowerCase() },
      { target: multicall3, allowFailure: false, callData: "0x3408e470" },
    );
    assert.ok(reads.length <= 48 && reads.every((read) => read.allowFailure));
    const result = entries(reads.length);
    if (result instanceof Response) return result;
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: encodeFunctionResult({ ...aggregate, result: [success(chain), ...result] }),
    });
  };
}

await test("worker identity is independently supplied and rejects extra credentials, selectors and unsupported profiles", () => {
  for (const manifest of [
    null,
    { ...fork, pin: undefined },
    { ...fork, profile: "base" },
    { ...fork, profile: "fixture" },
    { ...fork, pin: { ...fork.pin, instance: hash(0) } },
    { ...fork, calldata: "secret" },
    { ...fork, multicallCodeHash: "0x" },
    { ...fork, sources: [{ ...source, routePolicyVersion: undefined }] },
    { ...fork, sources: [{ ...source, deploymentBlock: 10 }] },
    { ...fork, sources: [{ ...source, chainId: 8453 }] },
    { ...fork, sources: [{ ...source, settlementToken: address(84) }] },
  ]) {
    assert.deepEqual(parseReaderConfig({ ...environment, CHAIN_READER_MANIFEST: JSON.stringify(manifest) }), {
      kind: "error",
      error: { code: "INVALID_READER_SETTINGS", field: "CHAIN_READER_MANIFEST" },
    });
  }
  for (const field of ["DEPLOYER_PRIVATE_KEY", "PGHOST", "PONDER_LOCAL_RPC_URL", "NODE_OPTIONS", "WALLET_RPC_URL"])
    assert.deepEqual(parseReaderConfig({ ...environment, [field]: "secret" }), {
      kind: "error",
      error: { code: "INVALID_READER_SETTINGS", field },
    });
  for (const invalid of [
    { ...routes[0], from: address(1) },
    { ...routes[0], target: address(1) },
    { method: "eth_call", params: [] },
    { method: "balanceOf", asset: address(1) },
    { method: "totalSupply", asset: address(0) },
  ])
    assert.equal(queries.safeParse([invalid]).success, false);
  assert.equal(queries.safeParse(Array.from({ length: 2049 }, () => routes[0])).success, false);
});

await test("fork rechecks include the actual chain id, pin height, pin hash and instance even at a quiet head", async () => {
  for (const bad of ["none", "chain", "instance", "pin", "height", "head"]) {
    const reply: Fetcher = async (_, init) => {
      const { id, method, params } = request.parse(JSON.parse(String(init?.body)));
      const pin = params[0] === toHex(10);
      const result =
        method === "eth_chainId"
          ? toHex(bad === "chain" ? 8453 : 31337)
          : method === "anvil_metadata"
            ? {
                chainId: 31337,
                instanceId: bad === "instance" ? hash(12) : fork.pin.instance,
                forkedNetwork: { forkBlockNumber: bad === "height" ? 11 : 10 },
              }
            : {
                number: params[0],
                timestamp: toHex(100),
                hash: pin ? (bad === "pin" ? hash(12) : fork.pin.blockHash) : bad === "head" ? hash(12) : head.hash,
                transactions: [],
              };
      return Response.json({ jsonrpc: "2.0", id, result });
    };
    const checked = await verification(config, reply).recheck(head);
    if (bad === "none") assert.equal(checked.kind, "ok");
    else
      assert.deepEqual(checked, {
        kind: "error",
        error: { code: bad === "head" ? "HEAD_CHANGED" : "FORK_IDENTITY_MISMATCH" },
      });
  }
});

await test("partial responses preserve raw zero, retry only invalid entries and never infer tradability", async () => {
  const counts: number[] = [];
  const reader = observations(
    config,
    responder((count) => {
      counts.push(count);
      return count === 3 ? [success(0n), { success: true, returnData: "0x" }, success(4n)] : [success(1n), success(3n)];
    }),
  );
  const first = await reader.collect(head, routes);
  assert.equal(first.kind, "ok");
  assert.deepEqual(
    first.value.map((row) => row.value),
    [
      { kind: "ok", value: 0n },
      { kind: "error", error: { code: "EMPTY_RESULT" } },
      { kind: "error", error: { code: "INVALID_RESULT" } },
    ],
  );
  assert.equal(stockRoutes(stocks, first.value).kind, "error");
  const second = await reader.collect(head, routes);
  assert.equal(second.kind, "ok");
  assert.deepEqual(stockRoutes(stocks, second.value), { kind: "ok", value: new Set([stocks[1]]) });
  assert.deepEqual(counts, [3, 2]);
});

await test("oversize batches split with a shared retry ceiling, preserving order and individual failures", async () => {
  const counts: number[] = [];
  const reader = observations(
    config,
    responder((count) => {
      counts.push(count);
      if (count > 1) return new Response(null, { status: 413 });
      return [success(BigInt(counts.length % 4))];
    }),
  );
  const result = await reader.collect(head, routes);
  assert.equal(result.kind, "ok");
  assert.deepEqual(counts, [3, 2, 1, 1, 1]);
  assert.deepEqual(
    result.value.map((row) => row.query.asset),
    stocks,
  );
  let attempts = 0;
  const oversized = observations(
    config,
    responder(() => {
      attempts++;
      return new Response(null, { status: 413 });
    }),
  );
  const many: ObservationQuery[] = Array.from({ length: 100 }, (_, i) => ({
    asset: address(i + 1),
    method: "totalSupply",
  }));
  const missing = await oversized.collect(head, many);
  assert.equal(missing.kind, "ok");
  assert.equal(attempts, 15); // 3 primary chunks plus at most 6 splits
  assert.ok(missing.value.every((row) => row.value.kind === "error" && row.value.error.code === "BATCH_LIMIT"));
});

await test("faulty required chain checks, missing rows and malformed data fail the batch", async () => {
  for (const [fetcher, code] of [
    [responder((count) => Array.from({ length: count }, () => success(1n)), 8453n), "CHAIN_MISMATCH"],
    [responder(() => []), "INVALID_MULTICALL"],
    [responder(() => Response.json({ id: 1, jsonrpc: "2.0", result: "0x" })), "INVALID_MULTICALL"],
  ] as const) {
    assert.deepEqual(await observations(config, fetcher).collect(head, routes), { kind: "error", error: { code } });
  }
});

await test("timeout aborts a blocked aggregate without replaying the group", async () => {
  let attempts = 0;
  const stalled: Fetcher = (_input, init) =>
    new Promise((_resolve, reject) => {
      attempts++;
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), {
        once: true,
      });
    });
  assert.deepEqual(await observations(config, stalled).collect(head, routes), {
    kind: "error",
    error: { code: "RPC_TIMEOUT" },
  });
  assert.equal(attempts, 1);
});

await test("historical V5 labels use the current canonical fork hash and a bad name leaves the symbol intact", async () => {
  const { token, log } = fixtures[7];
  const height = Number(log.blockNumber);
  const manifest = {
    ...fork,
    pin: { ...fork.pin, blockNumber: height + 1 },
    sources: [{ ...source, deploymentBlock: height + 2, routePolicyVersion: 2 }],
  };
  const settings = parseReaderConfig({ ...environment, CHAIN_READER_MANIFEST: JSON.stringify(manifest) });
  assert.equal(settings.kind, "ok");
  const calls: unknown[] = [];
  const reply: Fetcher = async (_, init) => {
    const { id, method, params } = request.parse(JSON.parse(String(init?.body)));
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return respond(toHex(31337));
    if (method === "anvil_metadata")
      return respond({ chainId: 31337, instanceId: fork.pin.instance, forkedNetwork: { forkBlockNumber: height + 1 } });
    if (method === "eth_getTransactionReceipt") return respond({ ...log, status: "0x1", logs: [log] });
    if (method === "eth_call") {
      calls.push(params[1]);
      const call = z.object({ to: z.literal(token), data: z.string() }).parse(params[0]);
      return respond(call.data === "0x95d89b41" ? encodeAbiParameters([{ type: "string" }], ["TEST"]) : "0xff");
    }
    if (params[0] === log.blockNumber)
      return respond({
        number: log.blockNumber,
        timestamp: log.blockTimestamp,
        hash: log.blockHash,
        parentHash: hash(21),
        transactions: [
          ...Array.from({ length: Number(log.transactionIndex) }, (_, i) => hash(i + 1)),
          log.transactionHash,
        ],
      });
    const current = params[0] === "latest";
    return respond({
      number: toHex(height + (current ? 3 : 1)),
      timestamp: toHex(100),
      hash: current ? head.hash : fork.pin.blockHash,
      transactions: [],
    });
  };
  const result = await verification(settings.value, reply).historical({
    address: contractAddress.parse(token),
    transaction: blockHash.parse(log.transactionHash),
  });
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value.launch.name, { kind: "none" });
  assert.deepEqual(result.value.launch.symbol, { kind: "some", value: "TEST" });
  assert.deepEqual(calls, Array(2).fill({ blockHash: head.hash, requireCanonical: true }));
});
