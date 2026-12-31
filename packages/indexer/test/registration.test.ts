import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  numberToHex,
  zeroAddress,
  zeroHash,
  type Address,
} from "viem";
import { proveRoute, routesAbi, type Registration, type StoredPath } from "../src/route-proof.js";

const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const weth = "0x4200000000000000000000000000000000000006";
const asset = numberToHex(7, { size: 20 });
const early = "0x250c9FB2b411B48273f69879007803790A6AeA47";
const v3 = "0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E";
const v4 = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const v5 = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const hook = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const legacy = { protocol: 1, tokens: [usdc, asset], fees: [10000], v4: [] } as const;
const invalid = { kind: "error", error: { code: "INVALID_ROUTE_PROOF" } };
type Tuple = Extract<StoredPath, { kind: 3 }>["route"];

function registration(issuer: Address, route: Tuple, positionId = 19n): Registration {
  const digest = keccak256(encodeAbiParameters([routesAbi[0].inputs[2]], [route]));
  return { asset, issuer, digest, positionId };
}
function direct(issuer: Address, route: Tuple, positionId = 0n, deadline = 101n) {
  return some({
    input: encodeFunctionData({
      abi: routesAbi,
      functionName: "registerRoute",
      args: [asset, issuer, route, positionId, deadline],
    }),
    timestamp: 100n,
  });
}

await test("direct registerRoute requires the exact canonical calldata and original position attestation", () => {
  const event = registration(early, legacy);
  const stored = { kind: 3, route: legacy } as const;
  const supplied = direct(early, legacy, 19n);
  assert.equal(proveRoute(event, stored, event.digest, none(), supplied).kind, "ok");
  assert.equal(supplied.kind, "some");
  for (const changed of [
    direct(early, legacy),
    direct(early, legacy, 18n),
    direct(early, legacy, 19n, 99n),
    direct(early, legacy, 19n, 1001n),
    direct(v3, legacy),
    direct(early, { ...legacy, fees: [500] }, 19n),
    some({ input: `${supplied.value.input}00` as const, timestamp: 100n }),
    some({ input: "0x1234" as const, timestamp: 100n }),
  ])
    assert.deepEqual(proveRoute(event, stored, event.digest, none(), changed), invalid);
  assert.deepEqual(proveRoute(event, stored, zeroHash, none(), supplied), invalid);
  assert.deepEqual(proveRoute({ ...event, digest: zeroHash }, stored, zeroHash, none(), supplied), invalid);
});

await test("state-only proofs never invent an attestation or trust an unsupported stored path", () => {
  const event = registration(v3, legacy);
  const stored = { kind: 3, route: legacy } as const;
  assert.deepEqual(proveRoute(event, stored, event.digest, none(), none()), {
    kind: "ok",
    value: {
      route: { kind: "v3", tokens: legacy.tokens, fees: legacy.fees },
      evidence: "state",
      attestationPositionId: null,
    },
  });
  assert.deepEqual(proveRoute(event, stored, event.digest, none(), direct(v3, legacy, 19n)), invalid);
  for (const route of [
    { ...legacy, fees: [99] },
    { ...legacy, tokens: [usdc, weth, asset], fees: [500, 10000] },
    { ...legacy, tokens: [usdc, asset, weth], fees: [100, 10000] },
    { ...legacy, tokens: [asset, usdc] },
  ] satisfies Tuple[]) {
    const receipt = registration(v3, route);
    assert.deepEqual(proveRoute(receipt, { kind: 3, route }, receipt.digest, none(), none()), invalid);
  }
  for (const changed of [
    { ...event, positionId: 0n },
    { ...event, issuer: asset },
    { ...event, asset: weth },
  ] satisfies Registration[])
    assert.deepEqual(proveRoute(changed, stored, event.digest, none(), none()), invalid);
});

await test("the locker path and native bridge enforce the policy-1 keys independently of the digest", () => {
  const bridge = { currency0: weth, currency1: usdc, tickSpacing: 60, fee: 3000, hooks: zeroAddress } as const;
  const pool = {
    currency0: asset,
    currency1: weth,
    tickSpacing: 200,
    fee: 0x800000,
    hooks: "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC",
  } as const;
  function check(route: Tuple, issuer: Address = v4, positionId = 19n) {
    const event = registration(issuer, route, positionId);
    return proveRoute(event, { kind: 3, route }, event.digest, none(), direct(issuer, route));
  }
  const route = { protocol: 0, tokens: [], fees: [], v4: [bridge, pool] } as const;
  assert.equal(check(route).kind, "ok");
  assert.equal(check({ ...route, v4: [{ ...pool, currency1: usdc }] }).kind, "ok");
  assert.equal(check({ ...route, v4: [bridge, { ...pool, fee: 0, hooks: hook }] }, v5, 0n).kind, "ok");
  for (const bad of [
    { ...route, v4: [{ ...bridge, fee: 500 }, pool] },
    { ...route, v4: [bridge, { ...pool, hooks: zeroAddress }] },
    { ...route, v4: [bridge, { ...pool, fee: 0 }] },
    { ...route, tokens: [asset] },
  ])
    assert.deepEqual(check(bad), invalid);
  assert.deepEqual(check(route, v5, 0n), invalid);
  assert.deepEqual(check(route, v4, 0n), invalid);
});

await test("direct native routes require matching market metadata and cannot masquerade as legacy paths", () => {
  const pool = { currency0: asset, currency1: usdc, tickSpacing: 200, fee: 0, hooks: hook } as const;
  const route = { protocol: 0, tokens: [], fees: [], v4: [pool] } as const;
  const event = registration(v5, route, 0n);
  const stored = { kind: 2, tickSpacing: 200, hook } as const;
  assert.deepEqual(proveRoute(event, stored, event.digest, none(), none()), invalid);
  assert.deepEqual(
    proveRoute(event, stored, event.digest, some({ asset, tickSpacing: 200, poolId: zeroHash }), none()),
    invalid,
  );
  assert.deepEqual(proveRoute(event, { kind: 3, route }, event.digest, none(), none()), invalid);
});

await test("ETH registration proofs require the exact policy 2 V5 bridge and asset keys", () => {
  const bridge = { currency0: zeroAddress, currency1: usdc, tickSpacing: 10, fee: 500, hooks: zeroAddress } as const;
  const key = { currency0: zeroAddress, currency1: asset, tickSpacing: 200, fee: 0, hooks: hook } as const;
  function check(pools: Tuple["v4"], policy: 1 | 2 = 2, issuer: Address = v5) {
    const route = { protocol: 0, tokens: [], fees: [], v4: pools } as const;
    const event = registration(issuer, route, issuer === v5 ? 0n : 19n);
    return proveRoute(event, { kind: 3, route }, event.digest, none(), direct(issuer, route), policy);
  }
  assert.equal(check([bridge, key]).kind, "ok");
  assert.deepEqual(check([bridge, key], 1), invalid);
  assert.deepEqual(check([bridge, key], 2, v4), invalid);
  for (const pools of [
    [key],
    [{ ...bridge, fee: 3000 }, key],
    [{ ...bridge, hooks: hook }, key],
    [bridge, { ...key, hooks: zeroAddress }],
    [bridge, { ...key, tickSpacing: 60 }],
    [bridge, { ...key, currency1: weth }],
  ] satisfies Tuple["v4"][])
    assert.deepEqual(check(pools), invalid);
});
