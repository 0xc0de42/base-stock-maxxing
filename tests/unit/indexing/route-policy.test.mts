import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, keccak256, parseAbiParameters, zeroAddress, type Hex } from "viem";
import { buildRoute, validateSavedRoute } from "../../../backend/src/indexing/routes/policy.js";
import {
  checkResult,
  inputResult,
  type LaunchFacts,
  type V3Pool,
} from "../../../packages/catalog-contracts/src/route-evidence.js";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.js";
import type { PoolKey } from "../../../packages/fusion-read/src/types.js";

const token = "0x1000000000000000000000000000000000000000";
const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
const v4 = "0xe85a59c628f7d27878aceb4bf3b35733630083a9";
const native = "0x572e88d3cd7f23e4241eb6cedd96667271bf09a0";
const hooks = "0x5e320ea6278107968c119942e57d876c5f922acc";
const pool: PoolKey = { currency0: token, currency1: weth, fee: 0, tickSpacing: 60, hooks };
const bridge: PoolKey = { currency0: weth, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: zeroAddress };
const reference = (key: PoolKey) =>
  keccak256(
    encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
      key.currency0,
      key.currency1,
      key.fee,
      key.tickSpacing,
      key.hooks,
    ]),
  );
const facts: LaunchFacts = {
  token,
  issuer: native,
  version: "v5",
  paired: weth,
  position: null,
  poolId: reference(pool),
  positionId: null,
  registration: null,
};
const positionId = (2n ** 256n - 1n).toString();
const pools: V3Pool[] = [
  {
    address: "0x2000000000000000000000000000000000000000",
    factory,
    token0: weth,
    token1: usdc,
    fee: 100,
    tickSpacing: 1,
  },
  {
    address: "0x3000000000000000000000000000000000000000",
    factory,
    token0: token,
    token1: weth,
    fee: 3000,
    tickSpacing: 60,
  },
];
const legacy = { kind: "v3", token, positionId, token0: token, token1: weth, fee: 3000, pools } as const;
const input = { kind: "v5", token, issuer: native, key: pool, poolId: reference(pool) } as const;
const bad = { kind: "error", error: "UNSUPPORTED_POOL" };

test("policy 1 V3 uses the launch position and verifies both pools, including the fixed WETH fee", () => {
  for (const { factory, version } of BASE_CLANKER_DEPLOYMENTS) {
    if (version === "v4" || version === "v5") continue;
    const lower = factory.toLowerCase();
    assert.ok(isHexAddress(lower));
    const launch = {
      ...facts,
      version,
      issuer: lower,
      poolId: null,
      positionId,
      position: { token0: token, token1: weth, fee: 3000 },
    } as const;
    const result = buildRoute(launch, legacy);
    assert.equal(result.kind, "ok", version);
    assert.deepEqual(result.value.route, { kind: "v3", tokens: [usdc, weth, token], fees: [100, 3000] });
    assert.equal(result.value.attestationPositionId, version === "v0" || version === "v1" ? positionId : "0");
    assert.ok(validateSavedRoute(launch, result.value));
    assert.deepEqual(buildRoute(launch, { ...legacy, positionId: "0" }), bad);
    assert.deepEqual(buildRoute(launch, { ...legacy, pools: [{ ...pools[0], fee: 500 }, pools[1]] }), bad);
    assert.deepEqual(buildRoute(launch, { ...legacy, pools: [pools[0], { ...pools[1], factory: token }] }), bad);
    assert.deepEqual(buildRoute(launch, { ...legacy, pools: [pools[0], { ...pools[1], tickSpacing: 1 }] }), bad);
    assert.deepEqual(buildRoute({ ...launch, issuer: native }, legacy), bad);
  }
});
function isHexAddress(value: string): value is Hex {
  return /^0x[a-f0-9]{40}$/.test(value);
}

test("V4 enforces dynamic fee, hook and paired currency while V5 enforces its original pool ID", () => {
  const key: PoolKey = { ...pool, currency1: usdc, fee: 0x800000, hooks: "0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc" };
  const locked = { kind: "v4", token, issuer: v4, key, locker: pools[0].address, positionId } as const;
  const launch = { ...facts, version: "v4", issuer: v4, paired: usdc, poolId: reference(key) } as const;
  const result = buildRoute(launch, locked);
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value.route, { kind: "v4", pools: [key] });
  assert.equal(result.value.attestationPositionId, "0");
  assert.deepEqual(buildRoute(launch, { ...locked, key: { ...key, fee: 0 } }), bad);
  assert.deepEqual(buildRoute(launch, { ...locked, key: { ...key, hooks } }), {
    kind: "error",
    error: "UNSUPPORTED_HOOK",
  });
  assert.deepEqual(buildRoute({ ...launch, paired: weth }, locked), { kind: "error", error: "UNSUPPORTED_CURRENCY" });
  assert.deepEqual(buildRoute(facts, { ...input, poolId: reference(key) }), bad);
  assert.deepEqual(buildRoute(facts, { ...input, key: { ...pool, tickSpacing: 32768 } }), bad);
  assert.deepEqual(buildRoute(facts, { ...input, key: { ...pool, currency0: weth, currency1: token } }), bad);
});

function routeDigest(pools: PoolKey[]) {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("(uint8,(address,address,uint24,int24,address)[],address[],uint24[])"), [
      [0, pools.map((key) => [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks] as const), [], []],
    ]),
  );
}

test("V5 reuses an exact registered route without discovery and fails closed on conflict", () => {
  const result = buildRoute(facts, input);
  assert.equal(result.kind, "ok");
  const route = { kind: "v4" as const, pools: [bridge, pool] };
  assert.deepEqual(result.value.route, route);
  assert.deepEqual(result.value.poolRefs, [reference(bridge), reference(pool)]);
  const digest = routeDigest(route.pools);
  assert.equal(result.value.digest, digest);
  const registration = { eventId: digest, positionId: "0", digest, route };
  assert.deepEqual(buildRoute({ ...facts, registration }, null), result);
  assert.deepEqual(buildRoute({ ...facts, registration: { ...registration, positionId: "123" } }, null), bad);
  assert.deepEqual(buildRoute({ ...facts, registration: { ...registration, digest: reference(pool) } }, null), bad);
  assert.equal(validateSavedRoute(facts, { ...result.value, poolRefs: [reference(pool), reference(bridge)] }), false);
  assert.equal(validateSavedRoute(facts, { ...result.value, digest: reference(pool) }), false);
});

test("the reader contract rejects partial passing results, zero liquidity and out-of-range uint256 values", () => {
  const pass = { kind: "registered", digest: reference(pool), liquidity: "1", buy: "90", sale: "88" };
  assert.equal(checkResult.safeParse(pass).success, true);
  assert.equal(checkResult.safeParse({ ...pass, liquidity: "0" }).success, false);
  assert.equal(checkResult.safeParse({ ...pass, sale: undefined }).success, false);
  assert.equal(inputResult.safeParse({ ...legacy, positionId: (2n ** 256n).toString() }).success, false);
  assert.equal(inputResult.safeParse({ ...legacy, calldata: "0x" }).success, false);
});

test("only policy 2 accepts the exact USDC to ETH bridge and V5 launch pool", () => {
  const asset: PoolKey = { currency0: zeroAddress, currency1: token, hooks, fee: 0, tickSpacing: 200 };
  const ethBridge: PoolKey = { currency0: zeroAddress, currency1: usdc, hooks: zeroAddress, fee: 500, tickSpacing: 10 };
  const launch = { ...facts, paired: zeroAddress, poolId: reference(asset) };
  const discovery = { ...input, key: asset, poolId: launch.poolId };
  assert.deepEqual(buildRoute(launch, discovery), { kind: "error", error: "UNSUPPORTED_CURRENCY" });
  const result = buildRoute(launch, discovery, 2);
  assert.equal(result.kind, "ok");
  const route = { kind: "v4" as const, pools: [ethBridge, asset] };
  assert.deepEqual(result.value.route, route);
  assert.deepEqual(result.value.poolRefs, [reference(ethBridge), launch.poolId]);
  assert.ok(validateSavedRoute(launch, result.value, 2));
  const digest = routeDigest(route.pools);
  const registration = { eventId: reference(asset), positionId: "0", digest, route };
  const registered = { ...launch, registration };
  assert.deepEqual(buildRoute(registered, null, 2), result);
  const invalidBridges: PoolKey[] = [
    bridge,
    { ...ethBridge, fee: 3000 },
    { ...ethBridge, hooks },
    { ...ethBridge, tickSpacing: 60 },
  ];
  for (const first of invalidBridges) {
    const pools = [first, asset];
    const forged = { ...registration, route: { ...route, pools }, digest: routeDigest(pools) };
    assert.deepEqual(buildRoute({ ...launch, registration: forged }, null, 2), bad);
  }
  for (const policy of [0, 1, 3]) {
    assert.equal(buildRoute(registered, null, policy).kind, "error");
    assert.equal(validateSavedRoute(launch, result.value, policy), false);
  }
  const invalidLaunches: LaunchFacts[] = [
    { ...launch, paired: null },
    { ...launch, paired: weth },
    { ...launch, poolId: null },
    { ...launch, poolId: reference(bridge) },
    { ...launch, issuer: v4, version: "v4" },
  ];
  for (const invalid of invalidLaunches) {
    assert.equal(buildRoute({ ...invalid, registration }, null, 2).kind, "error");
    assert.equal(validateSavedRoute(invalid, result.value, 2), false);
  }
  assert.deepEqual(buildRoute(launch, { ...discovery, poolId: reference(bridge) }, 2), bad);
  for (const key of [
    { ...asset, fee: 500 },
    { ...asset, tickSpacing: 60 },
    { ...asset, hooks: zeroAddress },
  ]) {
    const poolId = reference(key);
    assert.deepEqual(buildRoute({ ...launch, poolId }, { ...discovery, key, poolId }, 2), bad);
  }
});

test("policy 2 preserves WETH routes while unknown policies fail closed", () => {
  const result = buildRoute(facts, input);
  assert.equal(result.kind, "ok");
  assert.deepEqual(buildRoute(facts, input, 2), result);
  assert.deepEqual(buildRoute(facts, input, 3), bad);
  assert.equal(validateSavedRoute(facts, result.value, 3), false);
});
