import type { AbstractProvider } from "ethers";
import { present } from "../../../scripts/lib/values.cts";
import { testDouble } from "../../helpers/test-double.cts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import {
  decodeAssetLoadRequestV2,
  none,
  some,
  type AssetSourceHealth,
} from "@fusion/catalog-contracts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import {
  AbiCoder,
  BigNumberish,
  Interface,
  ZeroAddress,
  toBeHex,
} from "ethers";

const fixture = JSON.parse(
  await readFile(
    new URL(
      "../../../frontend/test/fixtures/clanker-v4-fork.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const { token, block, manifest } = fixture;
const bundle = await build({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/venues/clanker-eligibility.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const module = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/venues/clanker-eligibility.ts"),
};
Function(
  "module",
  "exports",
  bundle.outputFiles[0].text,
)(module, module.exports);
const { assessClankerConstituent } = module.exports;
const registry = "0xe85a59c628f7d27878aceb4bf3b35733630083a9";
const abi = AbiCoder.defaultAbiCoder();

function replay(
  override: (to: string, data: string) => string | undefined = () => undefined,
) {
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (n: unknown) => {
      assert.equal(n, block.number);
      return block;
    },
    getCode: async (address: unknown, n: unknown) => {
      assert.equal(address, token);
      assert.equal(n, block.number);
      return "0x01";
    },
    call: async (tx: { to: string; data: string; blockTag?: number }) => {
      assert.equal(tx.blockTag, block.number);
      const to = tx.to.toLowerCase();
      const value = override(to, tx.data) ?? fixture.calls[`${to} ${tx.data}`];
      assert.ok(value, `Unexpected call to ${to} with ${tx.data}`);
      return value;
    },
  };
  return testDouble<AbstractProvider>(provider) as AbstractProvider &
    typeof provider;
}

test("Base fork V4 registry and locker identify a WETH-paired constituent", async () => {
  const result = await assessClankerConstituent(
    replay(),
    manifest,
    token,
    block,
  );
  assert.equal(result.source, "clanker-v4");
  assert.equal(result.decimals, 18);
  assert.equal(result.route, null);
  assert.match(
    present(result.routeReason),
    /reviewed route to the settlement token/,
  );
  for (const [registered, hook, locker] of [
    [manifest.settlementToken, token, token],
    [token, ZeroAddress, token],
    [token, token, ZeroAddress],
  ]) {
    const provider = replay((to: string) =>
      to === registry
        ? abi.encode(
            ["address", "address", "address"],
            [registered, hook, locker],
          )
        : undefined,
    );
    await assert.rejects(
      () =>
        assessClankerConstituent(
          testDouble<import("ethers").AbstractProvider>(provider),
          manifest,
          token,
          block,
          [],
        ),
      /No verified.*registration/,
    );
  }
});

test("configured V4 paths require executor approval and active liquidity, explicit empty paths stay in-kind", async () => {
  // Simulate a separately configured direct pool and its validation responses.
  const key = {
    currency0: token,
    currency1: manifest.settlementToken,
    fee: 3000,
    tickSpacing: 60,
    hooks: ZeroAddress,
  };
  const configured = {
    ...manifest,
    assets: [{ address: token, routes: [key] }],
  };
  const executor = new Interface([
    "function validateRoute((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)[],address,address) view",
  ]);
  const data = executor.encodeFunctionData("validateRoute", [
    [key],
    manifest.settlementToken,
    token,
  ]);
  const manager = "0x498581ff718922c3f8e6a244956af099b2652b2b";
  const provider = (allowed: boolean, liquidity: BigNumberish) =>
    replay((to: string, calldata: string) => {
      if (
        to === manifest.contracts.executor.toLowerCase() &&
        calldata === data
      ) {
        if (!allowed) throw new Error("executor rejected configured route");
        return "0x";
      }
      if (to === manager)
        return abi.encode(
          ["bytes32[]"],
          [[toBeHex(1n << 96n, 32), toBeHex(liquidity, 32)]],
        );
    });
  const assess = (allowed: boolean, liquidity: bigint, route?: never[]) =>
    assessClankerConstituent(
      provider(allowed, liquidity),
      configured,
      token,
      block,
      route,
    );
  assert.deepEqual((await assess(true, 10n)).route, [key]);
  assert.match(
    present((await assess(false, 10n)).routeReason),
    /executor rejected/,
  );
  assert.match(
    present((await assess(true, 0n)).routeReason),
    /no active liquidity/,
  );
  assert.match(
    present((await assess(true, 10n, [])).routeReason),
    /No settlement swap route/,
  );
});

const legacyFactories: Record<string, string> = {
  v0: "0x250c9FB2b411B48273f69879007803790A6AeA47",
  v1: "0x9B84fcE5Dcd9a38d2D01d5D72373F6b6b067c3e1",
  v2: "0x732560fa1d1A76350b1A500155BA978031B53833",
  v3: "0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E",
  "v3.1": "0x2A787b2362021cC3eEa3C24C4748a6cD5B687382",
};
const v3Factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
const positionManager = "0x03a520b32c04bf3beef7beb72e919cf822ed34f1";
function legacyReplay(registeredVersion?: string) {
  return replay((to: string) => {
    if (to === registry)
      return abi.encode(
        ["address", "address", "address"],
        [ZeroAddress, ZeroAddress, ZeroAddress],
      );
    const group = Object.entries(legacyFactories).find(
      ([, address]) => address.toLowerCase() === to,
    );
    if (group)
      return abi.encode(
        ["address", "uint256", "address"],
        group[0] === registeredVersion
          ? [token, 17, registry]
          : [ZeroAddress, 0, ZeroAddress],
      );
    if (to === positionManager)
      return abi.encode(
        [
          "uint96",
          "address",
          "address",
          "address",
          "uint24",
          "int24",
          "int24",
          "uint128",
          "uint256",
          "uint256",
          "uint128",
          "uint128",
        ],
        [
          0,
          ZeroAddress,
          token,
          manifest.settlementToken,
          10000,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
        ],
      );
    if (to === v3Factory)
      return abi.encode(["address"], [manifest.contracts.adapter]);
  });
}

test("V2, V3 and V3.1 registry positions identify pricing pools independently from execution", async () => {
  for (const version of ["v2", "v3", "v3.1"]) {
    const result = await assessClankerConstituent(
      legacyReplay(version),
      manifest,
      token,
      block,
    );
    assert.equal(result.source, `clanker-${version}`);
    assert.equal(result.legacyPool, manifest.contracts.adapter);
    assert.equal(result.route, null);
  }
});

type Hint = { token: string; factory: string; txHash: string };
/** Answers one exact v2 lookup the way the backend does, and rejects any other request. */
function lookupReply(
  url: unknown,
  init: RequestInit | undefined,
  find: (address: string) => Hint | undefined,
  clanker: AssetSourceHealth["status"] = "healthy",
) {
  assert.equal(url, "/api/v1/load");
  const request = decodeAssetLoadRequestV2(JSON.parse(String(init?.body)));
  if (request.kind !== "ok" || request.value.kind !== "lookup")
    assert.fail("Expected a v2 lookup");
  const { scope, addresses } = request.value;
  assert.deepEqual(scope, {
    chainId: 8453,
    deploymentId: manifest.contracts.factory.toLowerCase(),
  });
  assert.equal(addresses.length, 1);
  const hint = find(addresses[0]);
  return Response.json({
    version: 2,
    kind: "lookup",
    scope,
    epoch: "test",
    sequence: 1,
    execution: { kind: "source-chain" },
    rows: [],
    sources: [
      {
        source: "clanker",
        status: clanker,
        reason: clanker === "healthy" ? none() : some("upstream-failure"),
        fetchedAtMs: none(),
        enumeration: "partial",
        refresh: "idle",
      },
    ],
    launchHints: hint ? [hint] : [],
  });
}
async function freshHints() {
  const compiled = await build({
    entryPoints: [
      new URL(
        "../../../frontend/src/fusion/live/venues/clanker-launch-hints.ts",
        import.meta.url,
      ).pathname,
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const loaded = {
    exports:
      {} as typeof import("../../../frontend/src/fusion/live/venues/clanker-launch-hints.ts"),
  };
  Function(
    "module",
    "exports",
    compiled.outputFiles[0].text,
  )(loaded, loaded.exports);
  return loaded.exports.launchHints(manifest);
}

test("V0 and V1 require a matching creation event on the canonical chain at the snapshot", async (context) => {
  const txHash = toBeHex(123, 32);
  const createdAt = { number: block.number - 100, hash: toBeHex(456, 32) };
  const topics: Record<string, string> = {
    v0: "0xcd465acec733178787a0c3bc8cd8f6eae657c45b61c6a3e15d13c176c9c536ad",
    v1: "0x0e9d60e5c5597233717659e7b39411e0a61e7177252521b9c6f515f75f6fef01",
  };
  let version = "v0";
  context.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) =>
    lookupReply(url, init, () => ({
      token,
      factory: legacyFactories[version].toLowerCase(),
      txHash,
    })),
  );
  const provider = legacyReplay();
  provider.getBlock = async (n) => (n === block.number ? block : createdAt);
  for (version of ["v0", "v1"]) {
    const log = {
      address: legacyFactories[version],
      topics: [topics[version]],
      data: abi.encode(["address", "uint256"], [token, 17]),
    };
    const valid = {
      status: 1,
      hash: txHash,
      blockNumber: createdAt.number,
      blockHash: createdAt.hash,
      logs: [log],
    };
    provider.getTransactionReceipt = async (hash: unknown) => {
      assert.equal(hash, txHash);
      return testDouble<import("ethers").TransactionReceipt>(valid);
    };
    const result = await assessClankerConstituent(
      testDouble<import("ethers").AbstractProvider>(provider),
      manifest,
      token,
      block,
      [],
    );
    assert.equal(result.source, `clanker-${version}`);
    assert.equal(result.legacyPool, manifest.contracts.adapter);
    for (const change of [
      { status: 0 },
      { hash: block.hash },
      { blockHash: block.hash },
      { blockNumber: block.number + 1 },
      { logs: [{ ...log, address: token }] },
      { logs: [{ ...log, topics: [block.hash] }] },
      {
        logs: [
          {
            ...log,
            data: abi.encode(
              ["address", "uint256", "address"],
              [registry, 17, token],
            ),
          },
        ],
      },
    ]) {
      provider.getTransactionReceipt = async () =>
        testDouble<import("ethers").TransactionReceipt>({
          ...valid,
          ...change,
        });
      await assert.rejects(
        assessClankerConstituent(
          testDouble<import("ethers").AbstractProvider>(provider),
          manifest,
          token,
          block,
        ),
        /No verified Base Clanker/,
      );
    }
  }
});

test("ten legacy picks share bounded backend lookups, reuse located hints, and retry failed lookups", async (context) => {
  const hints = await freshHints();
  const addresses = Array.from({ length: 10 }, (_, i) =>
    asAddress(toBeHex(i + 100, 20)),
  );
  const row = (address: string) => ({
    token: address,
    factory: legacyFactories.v1,
    txHash: toBeHex(17, 32),
  });
  let concurrent = 0,
    peak = 0,
    fail = true;
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    let requested = "";
    const reply = lookupReply(url, init, (address) => {
      requested = address;
      return row(address);
    });
    requests.push(requested);
    concurrent++;
    peak = Math.max(peak, concurrent);
    await new Promise((resolve) => setTimeout(resolve, 1));
    concurrent--;
    if (requested === addresses[1] && fail) {
      fail = false;
      return new Response(null, { status: 429 });
    }
    return reply;
  });
  assert.equal((await hints.lookup(addresses[0]))?.factory, legacyFactories.v1);
  assert.equal(requests.length, 1);
  const first = await Promise.allSettled(
    addresses.flatMap((address) => [
      hints.lookup(address),
      hints.lookup(address),
    ]),
  );
  assert.equal(first.filter((r) => r.status === "rejected").length, 2);
  assert.deepEqual(requests, addresses);
  assert.equal(peak, 1);
  const retry = await Promise.all(addresses.map((address) => hints.lookup(address)));
  assert(retry.every((hint) => hint?.txHash === toBeHex(17, 32)));
  assert.equal(requests.length, 11);
  hints.forget(addresses[0]);
  await hints.lookup(addresses[0]);
  assert.equal(requests.length, 12);
});

test("a launch lookup separates an unknown launch from an unavailable Clanker source", async (context) => {
  const hints = await freshHints();
  let hint: Hint | undefined;
  let status: AssetSourceHealth["status"] = "healthy";
  context.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) =>
    lookupReply(url, init, () => hint, status),
  );
  const picked = asAddress(token);
  assert.equal(await hints.lookup(picked), undefined);
  // Later factories have onchain registries, so their transactions are never used as a locator.
  hint = { token, factory: legacyFactories.v3, txHash: toBeHex(5, 32) };
  assert.equal(await hints.lookup(picked), undefined);
  hint = undefined;
  for (status of ["stale", "unavailable"] as const)
    await assert.rejects(hints.lookup(picked), /lookup is unavailable/);
  // A located launch is still only a locator: the receipt decides, so partial source health does not matter.
  hint = { token, factory: legacyFactories.v0, txHash: toBeHex(6, 32) };
  assert.deepEqual(await hints.lookup(picked), {
    factory: legacyFactories.v0,
    txHash: toBeHex(6, 32),
  });
  // A hint for another token breaks the contract and is never used.
  hints.forget(picked);
  hint = { ...hint, token: legacyFactories.v2 };
  await assert.rejects(hints.lookup(picked), /lookup is unavailable/);
});
