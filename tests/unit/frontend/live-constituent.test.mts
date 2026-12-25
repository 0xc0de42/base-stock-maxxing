import type { AbstractProvider } from "ethers";
import { addressBook, pick, fixtureValue } from "../../helpers/fixtures.cts";
import type {
  DeploymentManifest,
} from "../../../packages/fusion-read/src/types.ts";
import * as constituent from "../../../packages/fusion-read/src/constituent.ts";
import type { LaunchHints } from "../../../packages/fusion-read/src/launchHints.ts";
import { NATIVE_FACTORY_ABI, NATIVE_VAULT_ABI } from "../../../packages/fusion-read/src/nativeAbi.ts";
import { testDouble } from "../../helpers/test-double.cts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Interface,
  ZeroAddress,
  id,
  toBeHex,
} from "ethers";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../frontend",
);
const A = addressBook([
  "factory",
  "adapter",
  "executor",
  "implementation",
  "guard",
  "inventory",
  "quote",
  "account",
  "vault",
  "token",
  "native",
  "hook",
  "manager",
  "tracker",
  "foreignFactory",
  "foreignAdapter",
  "foreignExecutor",
]);
const W = 10n ** 18n;
const block = {
  number: 42,
  hash: id("clanker snapshot"),
  timestamp: 1_800_000_000,
};
const manifest: DeploymentManifest = {
  schemaVersion: 1,
  venue: "clanker" as const,
  chainId: 31337,
  settlementToken: A.quote,
  maxSupply: (1000n * W).toString(),
  contracts: pick(A, [
    "factory",
    "adapter",
    "executor",
    "implementation",
    "guard",
    "inventory",
  ]),
  native: {
    factory: A.native,
    hook: A.hook,
    poolManager: A.manager,
  },
};
const pool = {
  currency0: A.quote,
  currency1: A.token,
  fee: 0x800000,
  tickSpacing: 200,
  hooks: A.hook,
};
const interfaces = {
  factory: new Interface(NATIVE_FACTORY_ABI),
  adapter: new Interface(["function poolManager() view returns(address)"]),
  executor: new Interface([
    "function manager() view returns(address)",
    "function validateRoute((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)[],address,address) view",
  ]),
  vault: new Interface(NATIVE_VAULT_ABI),
  manager: new Interface(["function extsload(bytes32[]) view returns(bytes32[])"]),
  token: new Interface(["function decimals() view returns(uint8)"]),
};

function rpc(options: { rejectHook?: boolean; crossRegistered?: boolean; reorg?: boolean; foreignUnavailable?: boolean } = {}) {
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (n: string | number) => {
      assert(n === "latest" || n === block.number);
      return { ...block, hash: options.reorg ? id("new block") : block.hash };
    },
    getCode: async (address: string, n: unknown) => {
      assert.equal(n, block.number);
      return "0x6000";
    },
    call: async (tx: { to: string; data: string; blockTag?: number }) => {
      assert.equal(tx.blockTag, block.number);
      const address = tx.to.toLowerCase();
      const key = (Object.keys(A) as (keyof typeof A)[]).find(
        (k) => A[k].toLowerCase() === address,
      );
      assert(key, `Unknown fixture address ${address}`);
      if (
        options.foreignUnavailable &&
        ["foreignFactory", "foreignAdapter", "foreignExecutor"].includes(key)
      )
        throw new Error("foreign registry unavailable");
      let kind: string = key;
      if (key?.startsWith("foreign")) kind = key.slice(7).toLowerCase();
      const iface = (interfaces as Record<string, Interface>)[kind];
      assert(iface, `Unhandled fixture contract ${address}`);
      const parsed = iface.parseTransaction({ data: tx.data });
      assert(parsed);
      const { name, args } = parsed;
      let values: readonly unknown[] | undefined;
      if (kind === "factory") {
        values = fixtureValue(
          {
            launchAdapter: [
              key === "foreignFactory" ? A.foreignAdapter : A.adapter,
            ],
            executor: [
              key === "foreignFactory" ? A.foreignExecutor : A.executor,
            ],
            settlementToken: [A.quote],
            maxSupply: [1000n * W],
            predictVault: [A.vault],
            vaultOf: [
              (options.crossRegistered && key === "foreignFactory")
                ? A.vault
                : ZeroAddress,
            ],
            isVault: [true],
          },
          name,
        );
      } else if (kind === "adapter") {
        values = [A.manager];
      } else if (kind === "executor") {
        if (name === "validateRoute") {
          if (options.rejectHook) throw new Error("executor rejected hook");
          values = [];
        } else values = fixtureValue({ manager: [A.manager] }, name);
      } else if (kind === "token") {
        values = [18];
      } else if (kind === "vault") {
        values = fixtureValue(
          {
            token: [A.token],
            factory: [options.crossRegistered ? A.foreignFactory : A.factory],
            funded: [true],
            pool: Object.values(pool),
          },
          name,
        );
      } else if (kind === "manager")
        values = [
          Array.from({ length: args[0].length }, (_, i) =>
            toBeHex(
              i % 2 === 0 ? 1n << 96n : 10n,
              32,
            ),
          ),
        ];
      assert(values !== undefined, `Unhandled fixture ${key}.${name}`);
      return iface.encodeFunctionResult(name, values);
    },
  };
  return testDouble<AbstractProvider>(provider);
}

const noHints: LaunchHints = { lookup: async () => undefined, forget: () => undefined };

test("Cross-factory Fusion registration requires an explicitly approved, correctly bound funded vault", async () => {
  const foreign = {
    ...manifest,
    contracts: {
      ...manifest.contracts,
      factory: A.foreignFactory,
      adapter: A.foreignAdapter,
      executor: A.foreignExecutor,
    },
  };
  const result = await constituent.assessConstituent(
    rpc({ crossRegistered: true }),
    manifest,
    A.token,
    block,
    [],
    [foreign],
    noHints,
  );
  assert.equal(result.source, "fusion");
  assert.equal(result.vault?.toLowerCase(), A.vault);
  await assert.rejects(constituent.assessConstituent(rpc({ crossRegistered: true }), manifest, A.token, block, [], [], noHints), /^(?!TypeError)/);
  await assert.rejects(constituent.assessConstituent(
    rpc({ crossRegistered: true, foreignUnavailable: true }), manifest, A.token, block, [], [foreign], noHints));
  await assert.rejects(constituent.assessConstituent(
    rpc({ reorg: true }), manifest, A.token, block, [], [foreign], noHints), /snapshot/);
});

test("Stock catalogue labels alone do not admit collateral; reviewed direct routes expose only verified single-pool pricing", async () => {
  const stock = {
    ...manifest,
    assets: [
      {
        address: A.token,
        assetClass: "stock" as const,
        issuer: "Reviewed issuer",
        routes: [pool],
      },
    ],
  };
  await assert.rejects(
    constituent.assessConstituent(rpc(), stock, A.token, block, undefined, [], noHints),
    /exact-transfer review/,
  );
  const reviewed = {
    ...stock,
    assets: [{ ...stock.assets[0], exactTransferReviewed: true }],
  };
  const good = await constituent.assessConstituent(
    rpc(),
    reviewed,
    A.token,
    block,
    undefined,
    [],
    noHints,
  );
  assert.equal(good.source, "stock");
  assert.deepEqual(good.pricingPool, pool);
  const inKind = await constituent.assessConstituent(
    rpc(),
    reviewed,
    A.token,
    block,
    [],
    [],
    noHints,
  );
  assert.equal(inKind.route, null);
  assert.deepEqual(inKind.pricingPool, pool);
  const denied = await constituent.assessConstituent(
    rpc({ rejectHook: true }),
    reviewed,
    A.token,
    block,
    undefined,
    [],
    noHints,
  );
  assert.equal(denied.route, null);
  assert.equal(denied.pricingPool, undefined);
  await assert.rejects(
    constituent.assessConstituent(
      rpc(),
      { ...reviewed, assets: [{ ...reviewed.assets[0], issuer: "" }] },
      A.token,
      block,
      undefined,
      [],
      noHints,
    ),
    /issuer/,
  );
});

test("Generic assessor preserves the verified Clanker V4 registry and locker path", async () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(root, "test/fixtures/clanker-v4-fork.json"),
      "utf8",
    ),
  );
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async () => fixture.block,
    getCode: async (address: string) => {
      assert.equal(address.toLowerCase(), fixture.token.toLowerCase());
      return "0x01";
    },
    call: async (tx: { to: string; data: string; blockTag?: number }) => {
      assert.equal(tx.blockTag, fixture.block.number);
      const value = fixture.calls[`${tx.to.toLowerCase()} ${tx.data}`];
      assert.ok(value);
      return value;
    },
  };
  const result = await constituent.assessConstituent(
    testDouble<import("ethers").AbstractProvider>(provider),
    fixture.manifest,
    fixture.token,
    fixture.block,
    [],
    [],
    noHints,
  );
  assert.equal(result.source, "clanker-v4");
  assert.equal(result.route, null);
  assert(result.pricingPool);
});
