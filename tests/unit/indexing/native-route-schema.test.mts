import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, keccak256 } from "ethers";
import { encodeAbiParameters, parseAbiParameters, zeroAddress } from "viem";
import { pairTypeSchema, routeRequestSchema } from "@fusion/catalog-contracts";
import { registrationEvidence, verifier } from "../../../packages/catalog-contracts/src/fork-operations.js";
import { inputResult, path } from "../../../packages/catalog-contracts/src/route-evidence.js";
import { decodeExecutionRoute, encodeExecutionRoute, parseExecutionRoute } from "../../../packages/fusion-read/src/executionRoutes.js";
import { ROUTE_TUPLE } from "../../../packages/fusion-read/src/indexAbi.js";
import type { PoolKey } from "../../../packages/fusion-read/src/types.js";

const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const weth = "0x4200000000000000000000000000000000000006";
const token = "0x1000000000000000000000000000000000000000";
const issuer = "0x572e88d3cd7f23e4241eb6cedd96667271bf09a0";
const hooks = "0x5e320ea6278107968c119942e57d876c5f922acc";
const bridge: PoolKey = { currency0: zeroAddress, currency1: usdc, fee: 500, tickSpacing: 10, hooks: zeroAddress };
const asset: PoolKey = { currency0: zeroAddress, currency1: token, fee: 0, tickSpacing: 200, hooks };
const route = { kind: "v4", pools: [bridge, asset] } as const;
const hash = "0x" + "1".repeat(64);

test("native ETH, USDC and WETH V4 paths round-trip through the existing Solidity route tuple", () => {
  assert.equal(pairTypeSchema.parse("ETH"), "ETH");
  const coder = AbiCoder.defaultAbiCoder();
  for (const pools of [
    [bridge, asset],
    [{ ...asset, currency0: token, currency1: usdc }],
    [
      { ...bridge, currency0: weth, fee: 3000, tickSpacing: 60 },
      { ...asset, currency0: token, currency1: weth },
    ],
  ] satisfies PoolKey[][]) {
    const parsed = path.parse({ kind: "v4", pools });
    const encoded = coder.encode([ROUTE_TUPLE], [encodeExecutionRoute(parsed)]);
    const [tuple] = coder.decode([ROUTE_TUPLE], encoded);
    assert.deepEqual(path.parse(decodeExecutionRoute(tuple)), parsed);
    const expected = encodeAbiParameters(parseAbiParameters("(uint8,(address,address,uint24,int24,address)[],address[],uint24[])"), [
      [0, pools.map((p) => [p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks] as const), [], []],
    ]);
    assert.equal(keccak256(encoded), keccak256(expected));
  }
});

test("evidence and execution reject ETH endpoints, cycles, disconnected pools and altered keys", () => {
  for (const pools of [
    [bridge], [asset], [asset, bridge], [bridge, bridge], [bridge, asset, bridge],
    [{ ...bridge, currency0: weth }, asset], [bridge, { ...asset, currency0: token, currency1: usdc }],
    [{ ...bridge, hooks }, asset], [{ ...bridge, fee: 3000 }, asset], [{ ...bridge, tickSpacing: 60 }, asset],
    [bridge, { ...asset, currency1: zeroAddress }], [bridge, { ...asset, currency1: weth }],
    [bridge, { ...asset, hooks: zeroAddress }], [bridge, { ...asset, tickSpacing: 60 }], [bridge, { ...asset, fee: 1 }],
  ]) {
    const value = { kind: "v4", pools };
    assert.equal(path.safeParse(value).success, false);
    assert.throws(() => parseExecutionRoute(value));
  }
  const v3 = { kind: "v3", tokens: [usdc, zeroAddress, token], fees: [100, 500] };
  assert.equal(path.safeParse(v3).success, false);
  assert.throws(() => parseExecutionRoute(v3));
  const input = { kind: "v5", token, issuer, key: asset, poolId: hash };
  assert.ok(inputResult.safeParse(input).success);
  assert.equal(inputResult.safeParse({ ...input, token: issuer }).success, false);
  assert.equal(inputResult.safeParse({ kind: "v4", token, issuer, key: asset, positionId: "1", locker: token }).success, false);
});

test("ETH registration binds policy 2 and exact asset while policy 1 keeps its original fork identity", () => {
  const fork = {
    chainId: 31337, scopeId: "local", generationId: "one", profile: "dev", runtimeGeneration: "a".repeat(64),
    pinNumber: 77231149, pinHash: hash, instanceId: hash, deploymentHash: hash, factory: issuer, executor: hooks, headHash: hash,
  };
  const old = { fork, implementation: "LocalClankerVaultExecution", verifier: issuer, policy: 1 };
  assert.deepEqual(verifier.parse(old), old);
  const current = { ...old, fork: { ...fork, policy: 2 }, policy: 2 };
  assert.ok(verifier.safeParse(current).success);
  assert.equal(verifier.safeParse({ ...current, fork }).success, false);
  assert.equal(verifier.safeParse({ ...current, policy: 1 }).success, false);
  const evidence = {
    fork: current.fork, token, issuer, route, digest: hash, positionId: "0", expiresAtMs: 1,
    launch: { eventId: hash, blockNumber: 1, blockHash: hash, transactionHash: hash, transactionIndex: 0, logIndex: 0 },
  };
  assert.ok(registrationEvidence.safeParse(evidence).success);
  for (const change of [{ fork }, { token: issuer }, { positionId: "1" }, { issuer: zeroAddress }])
    assert.equal(registrationEvidence.safeParse({ ...evidence, ...change }).success, false);
  for (const field of ["factory", "executor", "token"]) {
    const request = { chainId: 31337, factory: issuer, executor: hooks, token, [field]: zeroAddress };
    assert.equal(routeRequestSchema.safeParse(request).success, false);
  }
});
