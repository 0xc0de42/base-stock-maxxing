import { checkStock } from "../reader/stock-check.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  concatHex,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  encodePacked,
  isHex,
  keccak256,
  multicall3Abi,
  parseAbiParameters,
  slice,
  toFunctionSelector,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { z } from "zod";
import { some } from "@fusion/catalog-contracts";
import { basketPrices, type HeldAsset } from "../reader/basket-prices.js";
import { nativeBridge } from "../../catalog-contracts/src/native-route.js";
import { localVerifier } from "../../catalog-contracts/src/fork-operations.js";
import { checkTask, type CheckTask } from "../../catalog-contracts/src/route-evidence.js";
import { parseReaderConfig } from "../reader/manifest.js";
import { checkSavedRoute } from "../reader/route-check.js";
import { collectRouteInput } from "../reader/route-input.js";
import { bound, poolId, routeTuple, validSavedPath } from "../reader/route-policy.js";
import { routeRpc } from "../reader/route-rpc.js";
import { multicall3, type Fetcher } from "../reader/verification.js";
import { routesAbi } from "../src/route-proof.js";

const address = (n: number) => toHex(n, { size: 20 });
const word = (n: number | bigint | string) => toHex(BigInt(n), { size: 32 });
const token = address(1),
  executor = address(4),
  factory = address(5),
  pool = address(8),
  bridgePool = address(9);
const issuer = "0x375c15db32d28cecdcab5c03ab889bf15cbd2c5e";
const early = "0x9b84fce5dcd9a38d2d01d5d72373f6b6b067c3e1";
const native = "0x572e88d3cd7f23e4241eb6cedd96667271bf09a0";
const nativeHook = "0x5e320ea6278107968c119942e57d876c5f922acc";
const positions = "0x03a520b32c04bf3beef7beb72e919cf822ed34f1";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const weth = "0x4200000000000000000000000000000000000006";
const v3Factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
const v3Quoter = "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a";
const manager = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const v4Quoter = "0x0d5e0f971ed27fbff6c2837bf31316121532048d";
const id = (1n << 200n) + 11n;
const head = { number: 31n, timestamp: 100n, hash: word(31) };
const fork = {
  profile: "dev",
  chainId: 31337,
  scopeId: "demo:fork",
  generationId: "g1",
  runtimeGeneration: "f".repeat(64),
  pinNumber: 12,
  pinHash: word(12),
  instanceId: word(23),
  deploymentHash: word(16),
  headHash: head.hash,
  factory,
  executor,
} as const;
const parsed = parseReaderConfig({
  EXPECTED_CHAIN_ID: "31337",
  CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
  FUSION_VALUATION_INTERVAL_MS: "15000",
  DATABASE_URL: "postgresql://chain_reader:secret@postgres:5432/fixture",
  CHAIN_SCOPE_ID: fork.scopeId,
  INDEX_GENERATION_ID: fork.generationId,
  CHAIN_READER_MANIFEST: JSON.stringify({
    profile: "dev",
    runtimeGeneration: fork.runtimeGeneration,
    pin: { blockNumber: 12, blockHash: word(12), instance: word(23) },
    settlementCodeHash: word(7),
    multicallCodeHash: word(9),
    sources: [
      {
        issuanceModel: "clanker-vault",
        chainId: 31337,
        executionVersion: 5,
        routePolicyVersion: 1,
        settlementToken: usdc,
        contracts: { executor, factory, implementation: address(2) },
        codeHashes: { executor: word(1), factory: word(2), implementation: word(3) },
        deploymentBlock: 16,
        anchorHash: word(16),
        executorDeployment: { deploymentBlock: 15, anchorHash: word(15), verifier: localVerifier },
      },
    ],
  }),
});
assert.equal(parsed.kind, "ok");
const config = parsed.value;
const aggregate = { abi: multicall3Abi, functionName: "aggregate3" } as const;
const transaction = z.strictObject({
  to: z.string(),
  gas: z.literal(toHex(4_000_000)),
  from: z.string().optional(),
  data: z.custom<Hex>(isHex),
});
const selector = toFunctionSelector;

function saved(bridge = false, version: "v1" | "v3" | "v5" = "v3", registered = false): CheckTask {
  const paired = bridge ? weth : usdc;
  const key = { currency0: token, currency1: paired, tickSpacing: 200, fee: 0, hooks: nativeHook } as const;
  const first = { currency0: weth, currency1: usdc, tickSpacing: 60, fee: 3000, hooks: zeroAddress } as const;
  const route: CheckTask["route"] =
    version === "v5"
      ? { kind: "v4", pools: bridge ? [first, key] : [key] }
      : { kind: "v3", tokens: bridge ? [usdc, weth, token] : [usdc, token], fees: bridge ? [100, 500] : [500] };
  const encoded =
    route.kind === "v3"
      ? { protocol: 1, v4: [], tokens: route.tokens, fees: route.fees }
      : { protocol: 0, v4: route.pools, tokens: [], fees: [] };
  const digest = keccak256(encodeAbiParameters([routesAbi[0].inputs[2]], [encoded]));
  const poolRefs =
    route.kind === "v3"
      ? bridge
        ? [bridgePool, pool]
        : [pool]
      : route.pools.map((p) =>
          keccak256(
            encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
              p.currency0,
              p.currency1,
              p.fee,
              p.tickSpacing,
              p.hooks,
            ]),
          ),
        );
  const now = Date.now();
  return checkTask.parse({
    id: "1",
    attempt: "2",
    revision: "01234567-89ab-4cde-a123-0123456789ab",
    fork,
    blockNumber: Number(head.number),
    version,
    token,
    issuer: version === "v5" ? native : version === "v1" ? early : issuer,
    positionId: version === "v5" ? null : id.toString(),
    position: null,
    paired,
    poolId: version === "v5" ? poolRefs.at(-1) : null,
    registration: registered
      ? { digest, route, eventId: word(11), positionId: version === "v5" ? "0" : id.toString() }
      : null,
    digest,
    route,
    poolRefs,
    attestationPositionId: version === "v1" ? id.toString() : "0",
    readiness: registered
      ? null
      : {
          binding: { fork, implementation: "LocalClankerVaultExecution", policy: 1, verifier: localVerifier },
          observedAtMs: now,
          expiresAtMs: now + 30000,
        },
  });
}

type Responder = (target: string, data: Hex, from?: string) => Hex;
function fixture(respond: Responder, code = "0x6000") {
  const metrics = { structural: 0, validation: 0, quotes: 0, simulations: 0, writes: 0 };
  const calls: string[] = [];
  const fetcher: Fetcher = async (_, init) => {
    const { id, params, method } = z
      .object({
        id: z.number(),
        method: z.enum(["eth_getCode", "eth_call"]),
        params: z.tuple([
          z.unknown(),
          z.strictObject({ blockHash: z.literal(head.hash), requireCanonical: z.literal(true) }),
        ]),
      })
      .parse(JSON.parse(String(init?.body)));
    const success = (result: string) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_getCode") {
      assert.equal(params[0], token);
      return success(code);
    }
    const tx = transaction.parse(params[0]);
    if (tx.to !== multicall3) return success(respond(tx.to, tx.data, tx.from));
    assert.equal(tx.from, undefined);
    const batch = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    assert.equal(batch.functionName, "aggregate3");
    const [[first, ...rest]] = batch.args;
    assert.equal(first.callData, "0x3408e470");
    const rows = rest.map(({ target, callData }) => {
      calls.push(callData.slice(0, 10));
      return { success: true, returnData: respond(target.toLowerCase(), callData) };
    });
    return success(
      encodeFunctionResult({ ...aggregate, result: [{ success: true, returnData: word(31337) }, ...rows] }),
    );
  };
  return { metrics, calls, rpc: routeRpc(config, head, fetcher, metrics) };
}

function structure(paired: Address): Responder {
  return (target, data) => {
    if (target === issuer) {
      assert.equal(slice(data, 0, 4), selector("deploymentInfoForToken(address)"));
      return concatHex([word(token), word(id), word(0)]);
    }
    if (target === positions) {
      assert.equal(slice(data, 4), word(id));
      return concatHex([
        word(0),
        word(0),
        word(token),
        word(paired),
        word(500),
        ...Array.from({ length: 7 }, () => word(0)),
      ]);
    }
    if (target === v3Factory) {
      const [a, b, tier] = decodeAbiParameters(parseAbiParameters("address,address,uint24"), slice(data, 4));
      if (tier === 100) {
        assert.deepEqual([a.toLowerCase(), b.toLowerCase()], [usdc, weth]);
        return word(bridgePool);
      }
      assert.deepEqual([a.toLowerCase(), b.toLowerCase(), tier], [paired, token, 500]);
      return word(pool);
    }
    assert.ok(target === pool || target === bridgePool);
    switch (data) {
      case selector("token0()"):
        return word(target === pool ? token : weth);
      case selector("token1()"):
        return word(target === pool ? paired : usdc);
      case selector("fee()"):
        return word(target === pool ? 500 : 100);
      case selector("tickSpacing()"):
        return word(target === pool ? 10 : 1);
      case selector("factory()"):
        return word(v3Factory);
      default:
        assert.fail("Unexpected discovery call");
    }
  };
}

await test("V3 looks up only missing launch facts, accepts the full position ID and verifies both canonical pools", async () => {
  for (const bridged of [false, true]) {
    const task = saved(bridged);
    const paired = bridged ? weth : usdc;
    const { rpc, calls } = fixture(structure(paired));
    const input = await collectRouteInput(rpc, task);
    assert.equal(input.kind, "v3");
    assert.equal(input.positionId, id.toString());
    assert.deepEqual(
      input.pools.map((item) => item.address),
      task.poolRefs,
    );
    assert.equal(calls.includes(selector("positions(uint256)")), true);
    const earlyTask = saved(bridged, "v1");
    earlyTask.position = { token0: token, token1: paired, fee: 500 };
    for (const known of [earlyTask, saved(bridged, "v3", true)]) {
      const warm = fixture(structure(paired));
      const observed = await collectRouteInput(warm.rpc, known);
      assert.equal(observed.kind, known.registration ? "registered" : "v3");
      assert.equal(warm.calls.length, task.poolRefs.length * 6);
      assert.equal(warm.calls.includes(selector("positions(uint256)")), false);
      assert.equal(warm.calls.includes(selector("deploymentInfoForToken(address)")), false);
    }
  }
});

await test("malformed structural subcalls stay missing, retry just the missing field, and reject contradicting spacing", async () => {
  const task = saved();
  const base = structure(usdc);
  let partial = true;
  const worker = fixture((target, data) => (partial && data === selector("tickSpacing()") ? "0x" : base(target, data)));
  assert.deepEqual(await collectRouteInput(worker.rpc, task), { kind: "unknown", reason: "RPC_FAILURE" });
  const before = worker.calls.length;
  partial = false;
  assert.equal((await collectRouteInput(worker.rpc, task)).kind, "v3");
  assert.deepEqual(worker.calls.slice(before), [selector("tickSpacing()")]);
  const wrong = fixture((target, data) => (data === selector("tickSpacing()") ? word(200) : base(target, data)));
  assert.deepEqual(await collectRouteInput(wrong.rpc, task), { kind: "rejected", reason: "UNSUPPORTED_POOL" });
});

function ethTask(): CheckTask {
  const observedAtMs = Date.now();
  const nativeFork = { ...fork, policy: 2 } as const;
  const key = { currency0: zeroAddress, currency1: token, tickSpacing: 200, fee: 0, hooks: nativeHook } as const;
  const route: CheckTask["route"] = { kind: "v4", pools: [nativeBridge, key] };
  const digest = keccak256(encodeAbiParameters([routesAbi[0].inputs[2]], [routeTuple(route)]));
  return checkTask.parse({
    ...saved(false, "v5"),
    fork: nativeFork,
    paired: zeroAddress,
    poolId: poolId(key),
    poolRefs: route.pools.map(poolId),
    route,
    digest,
    readiness: {
      binding: { fork: nativeFork, implementation: "LocalClankerVaultExecution", policy: 2, verifier: localVerifier },
      observedAtMs,
      expiresAtMs: observedAtMs + 30000,
    },
  });
}

await test("native saved routes require the V5 launch pair, pool and policy even after registration", () => {
  const task = ethTask();
  const registered = {
    ...task,
    registration: { digest: task.digest, route: task.route, positionId: "0", eventId: word(11) },
  };
  assert.equal(validSavedPath(registered), true);
  for (const patch of [{ fork }, { paired: null }, { paired: weth }, { poolId: null }, { poolId: word(3) }] as const)
    assert.equal(validSavedPath({ ...registered, ...patch }), false);
});

await test("V5 verifies the complete factory, hook and native pool tuple without using liquidity as structural evidence", async () => {
  for (const task of [saved(false, "v5"), saved(true, "v5"), ethTask()]) {
    const { poolId: id, paired } = task;
    assert.ok(id && paired);
    const reply: Responder = (target, data) => {
      switch (slice(data, 0, 4)) {
        case selector("isLaunchToken(address)"):
          return word(1);
        case selector("factory()"):
          return word(native);
        case selector("creatorRights(address)"):
          return concatHex([word(1), word(2), word(0), word(2), id, word(0)]);
        case selector("hook()"):
          return word(nativeHook);
        case selector("poolManager()"):
          return word(manager);
        case selector("tickSpacing()"):
          return word(200);
        case selector("poolConfig(bytes32)"):
          assert.equal(target, nativeHook);
          assert.equal(slice(data, 4), id);
          return concatHex([
            word(1),
            word(paired === zeroAddress ? 0 : 1),
            word(token),
            word(paired),
            ...Array.from({ length: 19 }, () => word(0)),
          ]);
        default:
          assert.fail("Unexpected native read");
      }
    };
    const result = await collectRouteInput(fixture(reply).rpc, task);
    assert.equal(result.kind, "v5");
    assert.equal(result.poolId, id);
    if (task.paired === zeroAddress) {
      for (const patch of [{ poolId: null }, { paired: null }]) {
        assert.deepEqual(await collectRouteInput(fixture(reply).rpc, { ...task, ...patch }), {
          kind: "unknown",
          reason: "INDEXING",
        });
      }
      for (const patch of [{ fork }, { paired: weth }, { issuer }, { poolId: word(2) }] as const) {
        assert.equal((await collectRouteInput(fixture(reply).rpc, { ...task, ...patch })).kind, "rejected");
      }
    }
    const wrong = fixture((target, data) => (data === selector("hook()") ? word(1) : reply(target, data)));
    assert.deepEqual(await collectRouteInput(wrong.rpc, task), { kind: "rejected", reason: "UNSUPPORTED_HOOK" });
  }
});

function market(task: CheckTask): Responder {
  const { route, registration } = task;
  const v3 = route.kind === "v3";
  return (target, data, from) => {
    const method = slice(data, 0, 4);
    if (from) {
      assert.equal(from, localVerifier);
      assert.equal(target, executor);
      const decoded = decodeFunctionData({ abi: routesAbi, data });
      assert.equal(decoded.functionName, "registerRoute");
      const [asset, factory, value, positionId, deadline] = decoded.args;
      assert.equal(asset.toLowerCase(), token);
      assert.equal(factory.toLowerCase(), task.issuer);
      assert.equal(positionId, BigInt(task.attestationPositionId));
      assert.equal(deadline, head.timestamp + 600n);
      assert.equal(keccak256(encodeAbiParameters([routesAbi[0].inputs[2]], [value])), task.digest);
      return "0x";
    }
    if (target === executor) {
      if (method === selector("assetKind(address)"))
        return word(registration ? (!v3 && task.poolRefs.length === 1 ? 2 : 3) : 0);
      assert.equal(method, selector("routeDigest(address)"));
      return registration ? registration.digest : zeroHash;
    }
    if (target === token) {
      assert.equal(method, selector("decimals()"));
      return word(18);
    }
    if (target === pool || target === bridgePool) {
      if (data === selector("slot0()"))
        return concatHex([word(1n << 96n), word(0), word(0), word(0), word(0), word(0), word(1)]);
      assert.equal(data, selector("liquidity()"));
      return word(target === pool ? 21 : 14);
    }
    if (target === manager) {
      assert.equal(method, selector("extsload(bytes32)"));
      const slot = BigInt(slice(data, 4));
      for (const ref of task.poolRefs) {
        const base = BigInt(keccak256(concatHex([ref, word(6)])));
        if (slot === base) return word(1n << 96n);
        if (slot === base + 3n) return word(21);
      }
      assert.fail("Non-route storage slot");
    }
    if (target === v3Quoter) {
      if (data === selector("factory()")) return word(v3Factory);
      if (data === selector("WETH9()")) return word(weth);
      const [path, amount] = decodeAbiParameters(parseAbiParameters("bytes,uint256"), slice(data, 4));
      assert.equal(amount, 1_000_000n);
      assert.equal(
        path,
        task.poolRefs.length === 1
          ? encodePacked(["address", "uint24", "address"], [token, 500, usdc])
          : encodePacked(["address", "uint24", "address", "uint24", "address"], [token, 500, weth, 100, usdc]),
      );
      assert.ok(
        [selector("quoteExactInput(bytes,uint256)"), selector("quoteExactOutput(bytes,uint256)")].includes(method),
      );
      return encodeAbiParameters(parseAbiParameters("uint256,uint160[],uint32[],uint256"), [1_000_000n, [], [], 12n]);
    }
    assert.equal(target, v4Quoter);
    if (data === selector("poolManager()")) return word(manager);
    const [[asset, path, amount]] = decodeAbiParameters(
      parseAbiParameters("(address,(address,uint24,int24,address,bytes)[],uint128)"),
      slice(data, 4),
    );
    const buy = method === selector("quoteExactOutput((address,(address,uint24,int24,address,bytes)[],uint128))");
    assert.equal(asset.toLowerCase(), token);
    assert.equal(amount, 1_000_000n);
    const expected = task.poolRefs.length === 1 ? [usdc] : buy ? [usdc, weth] : [weth, usdc];
    assert.deepEqual(
      path.map(([address]) => address.toLowerCase()),
      expected,
    );
    return concatHex([word(1_000_000), word(100)]);
  };
}

await test("direct and bridged V3 and V5 quote both ways without structural lookups, and simulate only unregistered inputs", async () => {
  for (const version of ["v1", "v3", "v5"] as const)
    for (const bridge of [true, false])
      for (const registered of [false, true]) {
        const task = saved(bridge, version, registered);
        const worker = fixture(market(task));
        const result = await checkSavedRoute(config, head, worker.rpc, task);
        assert.equal(result.kind, registered ? "registered" : "simulated");
        assert.equal(worker.metrics.quotes, 2);
        assert.equal(worker.metrics.simulations, registered ? 0 : 1);
        assert.equal(worker.metrics.structural, 0);
      }
});

await test("V5 native quotes cross ETH both ways at the same spot size before registration simulation", async () => {
  const task = ethTask();
  const nativeConfig = structuredClone(config);
  const [active] = nativeConfig.manifest.sources;
  assert.equal(active.issuanceModel, "clanker-vault");
  active.routePolicyVersion = 2;
  assert.equal(bound(config, head, task), false);
  assert.equal(bound(nativeConfig, head, task), true);
  const reply = market(task);
  const bridgeSlot = keccak256(concatHex([task.poolRefs[0], word(6)]));
  const output = selector("quoteExactOutput((address,(address,uint24,int24,address,bytes)[],uint128))");
  const input = selector("quoteExactInput((address,(address,uint24,int24,address,bytes)[],uint128))");
  const bridge = [usdc, 500, 10, zeroAddress, "0x"];
  const asset = [zeroAddress, 0, 200, nativeHook, "0x"];
  const respond: Responder = (target, data, from) => {
    if (target === manager) {
      const slot = slice(data, 4);
      if (slot === bridgeSlot) return word(3n << 96n);
      if (slot === keccak256(concatHex([task.poolRefs[1], word(6)]))) return word(5n << 96n);
    }
    if (target !== v4Quoter || data === selector("poolManager()")) return reply(target, data, from);
    const method = slice(data, 0, 4);
    assert.ok(method === input || method === output);
    const [[currency, path, amount]] = decodeAbiParameters(
      parseAbiParameters("(address,(address,uint24,int24,address,bytes)[],uint128)"),
      slice(data, 4),
    );
    assert.equal(currency, token);
    // Invert ETH/USDC, then multiply by ETH/token. Round only after both legs.
    assert.equal(amount, 2_777_777n);
    assert.deepEqual(
      path.map(([a, fee, spacing, hook, bytes]) => [a.toLowerCase(), fee, spacing, hook.toLowerCase(), bytes]),
      method === output ? [bridge, asset] : [asset, bridge],
    );
    return concatHex([word(method === output ? 1_010_979 : 969_158), word(100)]);
  };
  const worker = fixture(respond);
  assert.deepEqual(await checkSavedRoute(nativeConfig, head, worker.rpc, task), {
    kind: "simulated",
    readiness: task.readiness,
    buy: "1010979",
    sale: "969158",
    liquidity: "21",
    spotUsdc: "360000000000",
    tokenDecimals: 18,
  });
  assert.equal(worker.metrics.quotes, 2);
  assert.equal(worker.metrics.simulations, 1);

  const registered = {
    ...task,
    registration: { digest: task.digest, route: task.route, positionId: "0", eventId: word(11) },
    readiness: null,
  };
  const current = market(registered);
  const refresh = fixture((target, data) => (target === executor ? current : respond)(target, data));
  assert.deepEqual(await checkSavedRoute(nativeConfig, head, refresh.rpc, registered), {
    kind: "registered",
    digest: task.digest,
    buy: "1010979",
    sale: "969158",
    liquidity: "21",
    spotUsdc: "360000000000",
    tokenDecimals: 18,
  });
  assert.equal(refresh.metrics.quotes, 2);
  assert.equal(refresh.metrics.simulations, 0);

  for (const [method, value, reason] of [
    [output, 4_455_446, "INSUFFICIENT_LIQUIDITY"],
    [input, 2, "SALE_FAILED"],
    [input, null, "RPC_FAILURE"],
  ] as const) {
    const failed = fixture((target, data, from) => {
      if (slice(data, 0, 4) !== method) return respond(target, data, from);
      return value === null ? "0x" : concatHex([word(value), word(100)]);
    });
    assert.deepEqual(await checkSavedRoute(nativeConfig, head, failed.rpc, task), {
      kind: value === null ? "unknown" : "failed",
      reason,
    });
    assert.equal(failed.metrics.simulations, 0);
  }
});

await test("registration, manifest, issuer, readiness and digest mismatches fail closed before quotes", async () => {
  const task = saved();
  assert.equal(bound(config, head, task), true);
  for (const bad of [
    { executor: address(71) },
    { instanceId: word(85) },
    { pinHash: word(31) },
    { headHash: word(33) },
    { generationId: "g2" },
  ])
    assert.equal(bound(config, head, { ...task, fork: { ...fork, ...bad } }), false);
  const worker = fixture(market(task));
  for (const change of [
    { digest: word(77) },
    { issuer: address(1) },
    { poolRefs: [word(9)] },
    { attestationPositionId: id.toString() },
  ])
    assert.deepEqual(await checkSavedRoute(config, head, worker.rpc, { ...task, ...change }), {
      kind: "failed",
      reason: "UNSUPPORTED_POOL",
    });
  assert.equal(worker.calls.length, 0);
  assert.ok(task.readiness);
  for (const readiness of [
    null,
    { ...task.readiness, expiresAtMs: Date.now() - 1 },
    { ...task.readiness, binding: { ...task.readiness.binding, verifier: address(41) } },
  ])
    assert.deepEqual(await checkSavedRoute(config, head, worker.rpc, { ...task, readiness }), {
      kind: "failed",
      reason: "REGISTRATION_DISABLED",
    });
  assert.equal(worker.metrics.quotes, 0);
  assert.equal(worker.metrics.simulations, 0);
  const registered = saved(false, "v3", true);
  const ahead = fixture(market(registered));
  assert.deepEqual(await checkSavedRoute(config, head, ahead.rpc, task), { kind: "unknown", reason: "INDEXING" });
  for (const method of ["assetKind(address)", "routeDigest(address)"]) {
    const conflict = fixture((target, data) =>
      slice(data, 0, 4) === selector(method) ? word(1) : market(registered)(target, data),
    );
    assert.deepEqual(await checkSavedRoute(config, head, conflict.rpc, registered), {
      kind: "failed",
      reason: "UNSUPPORTED_POOL",
    });
  }
});

await test("missing token code, failed pool reads, zero depth, budget excess and dust proceeds are distinct outcomes", async () => {
  const task = saved(false, "v3", true);
  const reply = market(task);
  assert.deepEqual(await checkSavedRoute(config, head, fixture(reply, "0x").rpc, task), {
    kind: "failed",
    reason: "NOT_ON_FORK",
  });
  const quote = (n: bigint) =>
    encodeAbiParameters(parseAbiParameters("uint256,uint160[],uint32[],uint256"), [n, [], [], 1n]);
  for (const [method, response, reason] of [
    ["decimals()", word(19), "UNSUPPORTED_POOL"],
    ["liquidity()", "0x", "RPC_FAILURE"],
    ["liquidity()", word(0), "INSUFFICIENT_LIQUIDITY"],
    ["quoteExactOutput(bytes,uint256)", quote(4_455_446n), "INSUFFICIENT_LIQUIDITY"],
    ["quoteExactInput(bytes,uint256)", quote(2n), "SALE_FAILED"],
    ["quoteExactInput(bytes,uint256)", "0x", "RPC_FAILURE"],
  ] as const) {
    const worker = fixture((target, data) => (slice(data, 0, 4) === selector(method) ? response : reply(target, data)));
    assert.deepEqual(await checkSavedRoute(config, head, worker.rpc, task), {
      kind: reason === "RPC_FAILURE" ? "unknown" : "failed",
      reason,
    });
  }
});

await test("held stocks use exact raw units, retain other prices on missing liquidity and reuse shared executor reads", async () => {
  const held: HeldAsset = { factory, vault: address(11), executor, asset: token, version: 5, registration: null };
  const response: Responder = (target, data) => {
    if (target === executor) {
      if (slice(data, 0, 4) === selector("assetKind(address)")) return word(1);
      assert.equal(slice(data, 0, 4), selector("stockPool(address)"));
      return slice(data, 4) === word(token) ? word(pool) : word(bridgePool);
    }
    if (data === selector("token0()")) return word(target === pool ? token : address(2));
    if (data === selector("token1()")) return word(usdc);
    if (data === selector("liquidity()")) return word(target === pool ? 1 : 0);
    assert.equal(data, selector("slot0()"));
    return concatHex([word((1n << 96n) + 1n), word(0), word(0), word(0), word(0), word(1)]);
  };
  const { rpc, metrics, calls } = fixture(response);
  const result = await basketPrices(
    rpc,
    [held, { ...held, vault: address(13) }, { ...held, asset: address(2) }],
    some(factory),
    Date.now() + 5000,
  );
  assert.equal(result.length, 2);
  for (const price of result) {
    assert.equal(price.method, "aerodrome");
    assert.equal(price.numerator, ((1n << 96n) + 1n) ** 2n);
    assert.equal(price.denominator, 1n << 192n);
  }
  assert.equal(calls.filter((call) => call === selector("stockPool(address)")).length, 2);
  assert.equal(metrics.simulations + metrics.quotes + metrics.writes, 0);
});

await test("pinned holding observations require the registered path digest for V5 and the vault's route for V2", async () => {
  for (const kind of ["v5", "v3"] as const)
    for (const bridge of [true, false]) {
      const task = saved(bridge, kind, true);
      const held: HeldAsset = {
        factory,
        vault: address(11),
        executor,
        asset: token,
        version: 5,
        registration: task.digest,
      };
      const route = task.route;
      const encoded = encodeAbiParameters(
        [routesAbi[0].inputs[2]],
        [
          route.kind === "v3"
            ? { protocol: 1, v4: [], tokens: route.tokens, fees: route.fees }
            : { protocol: 0, v4: route.pools, tokens: [], fees: [] },
        ],
      );
      const respond: Responder = (target, data) => {
        const signature = slice(data, 0, 4);
        if (target === held.vault) {
          assert.equal(signature, selector("executionRoute(address)"));
          return encoded;
        }
        if (signature === selector("legacyRoute(address)")) return encoded;
        if (signature === selector("clankerTickSpacing(address)")) return word(200);
        if (signature === selector("hook()")) return word(nativeHook);
        if (
          target === executor ||
          target === manager ||
          signature === selector("liquidity()") ||
          signature === selector("slot0()")
        )
          return market(task)(target, data);
        return structure(bridge ? weth : usdc)(target, data);
      };
      const { rpc, metrics } = fixture(respond);
      const price = async (item: HeldAsset) => basketPrices(rpc, [item], some(factory), Date.now() + 5000);
      const [valid] = await price(held);
      assert.ok(valid);
      assert.equal(valid.method, route.kind);
      assert.equal(valid.numerator, valid.denominator);
      assert.deepEqual(await price({ ...held, registration: null }), []);
      assert.deepEqual(await price({ ...held, registration: word(7) }), []);
      const [legacy] = await price({ ...held, factory: address(22), version: 2, registration: null });
      assert.equal(legacy.method, valid.method);
      assert.equal(metrics.simulations + metrics.quotes + metrics.writes, 0);
    }
});

await test("stock qualification uses the same spot-sized quantity in both directions and rejects missing or zero sales", async () => {
  for (const outcome of ["ready", "sale_failed", "rpc_failure", "unusable", "buy_failed"] as const) {
    const quantities: bigint[] = [];
    const { rpc } = fixture((target, data) => {
      if (target === executor) return word(pool);
      if (target === token) return word(8);
      if (target === pool) {
        switch (data) {
          case toFunctionSelector("token0()"):
            return word(token);
          case toFunctionSelector("token1()"):
            return word(usdc);
          case toFunctionSelector("liquidity()"):
            return word(outcome === "unusable" ? 0 : 500000);
          default:
            return concatHex([word(1n << 95n), word(0), word(0), word(0), word(0), word(1)]);
        }
      }
      const [, input, amount] = decodeAbiParameters(
        parseAbiParameters("address,address,uint256,uint160"),
        slice(data, 4),
      );
      quantities.push(amount);
      const sale = input.toLowerCase() === token;
      if (sale && outcome === "rpc_failure") return "0x";
      return concatHex([
        word((sale ? outcome === "sale_failed" : outcome === "buy_failed") ? 0 : 1_000_000),
        word(1),
        word(1),
      ]);
    });
    const result = await checkStock(rpc, executor, token, pool);
    assert.equal(result.outcome, outcome);
    if (result.outcome === "ready") assert.equal(result.spot, "25");
    assert.deepEqual(
      quantities,
      outcome === "unusable" ? [] : outcome === "buy_failed" ? [4000000n] : [4000000n, 4000000n],
    );
  }
});
