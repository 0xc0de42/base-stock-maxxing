import { present } from "../../../scripts/lib/values.cts";
import type { AbstractProvider, Result } from "ethers";
import { addressBook, pick, fixtureValue } from "../../helpers/fixtures.cts";
import type {
  LaunchDraft,
  DeploymentManifest,
  Address,
  VenueContext,
} from "../../../frontend/src/fusion/live/types.ts";
import {
  arrayValue,
  stringValue,
  recordValue,
} from "../../helpers/assert-values.cts";
import { testDouble } from "../../helpers/test-double.cts";
type BundledModules = {
  "bankr-protocol": typeof import("../../../frontend/src/fusion/live/venues/bankr-protocol.ts");
  "bankr-routes": typeof import("../../../frontend/src/fusion/live/venues/bankr-routes.ts");
  bankr: typeof import("../../../frontend/src/fusion/live/venues/bankr.ts");
  constituent: typeof import("../../../frontend/src/fusion/live/venues/constituent.ts");
  "bankr-plan": typeof import("../../../frontend/src/fusion/live/server/bankr-plan.ts");
  RevenueMarketActions: typeof import("../../../frontend/src/fusion/live/RevenueMarketActions.tsx");
};
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  AbiCoder,
  BytesLike,
  Interface,
  ParamType,
  ZeroAddress,
  ZeroHash,
  id,
  keccak256,
  toBeHex,
} from "ethers";
import { PoolKey } from "../../../frontend/src/fusion/live/types.ts";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../frontend",
);
const require = createRequire(path.join(root, "package.json")),
  Module = require("node:module");
const built = await build({
  entryPoints: [
    "venues/bankr-protocol.ts",
    "venues/bankr-routes.ts",
    "venues/bankr.ts",
    "venues/constituent.ts",
    "server/bankr-plan.ts",
    "RevenueMarketActions.tsx",
  ].map((p) => path.join(root, "src/fusion/live", p)),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["ethers"],
  write: false,
  outdir: "/unused-bankr-tests",
});
function bundled<K extends keyof BundledModules>(name: K): BundledModules[K] {
  const output = built.outputFiles.find((f) => f.path.endsWith(`/${name}.js`));
  assert(output);
  const m = new Module(path.join(root, `${name}.test.cjs`));
  m.filename = path.join(root, `${name}.test.cjs`);
  m.paths = Module._nodeModulePaths(root);
  m._compile(output.text, m.filename);
  return m.exports;
}
const protocol = bundled("bankr-protocol"),
  routes = bundled("bankr-routes"),
  venue = bundled("bankr").bankrVenue;
const constituent = bundled("constituent"),
  server = bundled("bankr-plan");
const { holderRewardClaimBlocker } = bundled("RevenueMarketActions");
const planner = require("./src/fusion/live/server/bankr/bankr-planner.cjs");
const native = require("./src/fusion/live/venues/bankr-published.json"),
  planAbi = require("./src/fusion/live/server/bankr/bankr-native.json");
const fusionAbi = require("./src/fusion/live/server/bankr/fusion-bankr-abis.json");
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
  "ledger",
  "manager",
  "settings",
  "registry",
  "escrow",
  "deployer",
  "tracker",
  "bnkr",
  "oldBnkr",
  "other",
  "foreignFactory",
  "foreignAdapter",
  "foreignExecutor",
]);
const W = 10n ** 18n,
  Q = 10n ** 6n,
  coder = AbiCoder.defaultAbiCoder();
const block = {
  number: 42,
  hash: id("bankr snapshot"),
  timestamp: 1_800_000_000,
};
const manifest: DeploymentManifest = {
  schemaVersion: 1,
  venue: "bankr" as const,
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
    ledger: A.ledger,
    poolManager: A.manager,
    settings: A.settings,
  },
};
const pool = {
  currency0: A.quote,
  currency1: A.token,
  fee: 0x800000,
  tickSpacing: 200,
  hooks: A.hook,
};
const poolId = keccak256(
  coder.encode(
    ["address", "address", "uint24", "int24", "address"],
    Object.values(pool),
  ),
);
const emptyAuth = { nonce: ZeroHash, deadline: 0n, signature: "0x" },
  emptyPrice = {
    priceUsdE18: 0n,
    observedAt: 0n,
    expiresAt: 0n,
    signature: "0x",
  };
const draft = (): LaunchDraft & {
  salt: `0x${string}`;
  venueOptions: {
    poolShares: string;
    curveId: number;
    buyFeePips: number;
    sellFeePips: number;
    holdersBps: number;
    autoLpBps: number;
    devBuyMinOut: string;
  };
} => ({
  name: "Fusion Bankr",
  symbol: "FBNK",
  metadataURI: "ipfs://final-metadata",
  salt: id("fixed creator salt") as `0x${string}`,
  seedShares: 200n * W,
  minCreatorShares: 100n * W,
  quoteBudget: 0n,
  basket: { assets: [A.quote], amounts: [1000n * Q], routes: [[]] },
  revenue: {
    denominator: 10000,
    accumulation: 0,
    retirement: 0,
    minStrategyQuote: 0n,
  },
  mode: "inKind" as const,
  venueOptions: {
    poolShares: (100n * W).toString(),
    curveId: 0,
    buyFeePips: 20000,
    sellFeePips: 30000,
    holdersBps: 2000,
    autoLpBps: 0,
    devBuyMinOut: "0",
  },
});
const context = (provider: object | null): VenueContext => ({
  provider: testDouble<import("ethers").AbstractProvider>(provider ?? {}),
  manifest,
  account: A.account,
});
const request = (d = draft()) =>
  JSON.parse(
    protocol.bankrJson(protocol.bankrPrepareRequest(context(null), d, d.salt)),
  );
type AbiValue =
  | string
  | boolean
  | bigint
  | AbiValue[]
  | { [key: string]: AbiValue };
function blank(type: ParamType): AbiValue {
  if (type.baseType === "array")
    return Array.from({ length: Math.max(type.arrayLength ?? 0, 0) }, () =>
      blank(type.arrayChildren!),
    );
  if (type.baseType === "tuple")
    return Object.fromEntries(
      type.components!.map((p, i) => [p.name || String(i), blank(p)]),
    );
  if (type.type === "bool") return false;
  if (type.type === "address") return ZeroAddress;
  if (type.type === "string") return "";
  if (/^bytes\d+$/.test(type.type))
    return toBeHex(0, Number(type.type.slice(5)));
  if (type.type === "bytes") return "0x";
  return 0n;
}
function blankObject(type: ParamType): Record<string, AbiValue> {
  const value = blank(type);
  // Fixture response tables evaluate all entries, including tuple defaults while
  // answering scalar getters. Preserve object-spread coercion for those entries.
  return Object.fromEntries(Object.entries(value)) as Record<string, AbiValue>;
}
const interfaces = {
  factory: new Interface(fusionAbi.factory),
  adapter: new Interface(fusionAbi.adapter),
  executor: new Interface(require("./src/fusion/live/abis/V4Executor.json")),
  vault: new Interface(require("./src/fusion/live/abis/FusionVault.json")),
  native: new Interface([
    ...planAbi.factory,
    ...native.factory.filter(
      (a: { type: string; name?: string }) =>
        !planAbi.factory.some(
          (b: { type: string; name?: string }) =>
            b.type === a.type && b.name === a.name,
        ),
    ),
  ]),
  settings: new Interface(planAbi.settings),
  registry: new Interface(planAbi.registry),
  deployer: new Interface(native.deployer),
  tracker: new Interface(native.holder),
  manager: new Interface([
    "function extsload(bytes32[]) view returns(bytes32[])",
  ]),
  token: new Interface([
    "function factory() view returns(address)",
    "function tradingStart() view returns(uint64)",
    "function balanceLimitEnd() view returns(uint64)",
    "function rewardHook() view returns(address)",
    "function balanceOf(address) view returns(uint256)",
    "function decimals() view returns(uint8)",
    "function symbol() view returns(string)",
    "function name() view returns(string)",
  ]),
};
const termsHash = id("native resolved terms"),
  termsCalls = [];
const normalize = (value: PoolKey[] | null) =>
  JSON.parse(
    JSON.stringify(value, (_, v) =>
      typeof v === "string" ? v.toLowerCase() : v,
    ),
  );
function rpc(
  options: {
    chainId?: bigint;
    tradingStart?: number | (number | undefined);
    capEnd?: number | (number | undefined);
    balance?: bigint;
    legs?: bigint[];
    planning?: boolean;
    paused?: boolean;
    gated?: boolean;
    authRequired?: boolean;
    override?:
      | ((key: string, name: string) => string[] | undefined)
      | (
          | ((
              key: string,
              name: string,
            ) =>
              | (
                  | string
                  | {
                      currency0: string;
                      currency1: string;
                      fee: number;
                      tickSpacing: number;
                      hooks: string;
                    }
                )[]
              | undefined)
          | undefined
        )
      | (
          | ((k: string, n: string) => string[] | undefined)
          | ((k: string, n: string, args: string[]) => boolean[] | undefined)
          | undefined
        );
    unregistered?: boolean | undefined;
    zeroLiquidity?: boolean | undefined;
    rejectHook?: (boolean | undefined) | boolean;
    foreignUnavailable?: boolean;
    reorg?: boolean;
    crossRegistered?: boolean;
    registered?: boolean;
    excluded?: boolean;
    past?: boolean;
  } = {},
) {
  const calls: { key: string; name: string; args: Result }[] = [];
  const provider = {
    getNetwork: async () => ({ chainId: options.chainId ?? 31337n }),
    getBlock: async (n: string | number) => {
      assert(n === "latest" || n === block.number);
      return { ...block, hash: options.reorg ? id("new block") : block.hash };
    },
    getCode: async (address: string, n: unknown) => {
      assert.equal(n, block.number);
      return options.planning &&
        ([A.vault, A.token, A.escrow] as string[]).includes(
          address.toLowerCase(),
        )
        ? "0x"
        : "0x6000";
    },
    call: async (tx: { to: string; data: string; blockTag?: number }) => {
      assert.equal(tx.blockTag, block.number);
      const address = tx.to.toLowerCase();
      let key = (Object.keys(A) as (keyof typeof A)[]).find(
        (k) => A[k].toLowerCase() === address,
      );
      assert(key, `Unknown fixture address ${address}`);
      if (
        options.foreignUnavailable &&
        ["foreignFactory", "foreignAdapter", "foreignExecutor"].includes(key)
      )
        throw new Error("foreign registry unavailable");
      let kind: string = key;
      if (["quote", "bnkr", "oldBnkr", "other"].includes(key)) kind = "token";
      if (key?.startsWith("foreign")) kind = key.slice(7).toLowerCase();
      const iface = (interfaces as Record<string, Interface>)[kind];
      assert(iface, `Unhandled fixture contract ${address}`);
      const parsed = iface.parseTransaction({ data: tx.data });
      assert(parsed);
      const { name, args } = parsed;
      calls.push({ key, name, args });
      let values: readonly unknown[] | undefined;
      const override = options.override?.(key, name, args);
      if (override !== undefined) values = override;
      else if (kind === "factory") {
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
              options.registered === true ||
              (options.crossRegistered && key === "foreignFactory")
                ? A.vault
                : ZeroAddress,
            ],
            isVault: [true],
          },
          name,
        );
      } else if (kind === "adapter") {
        values = fixtureValue(
          {
            fusionFactory: [
              key === "foreignAdapter" ? A.foreignFactory : A.factory,
            ],
            nativeFactory: [A.native],
            nativeHook: [A.hook],
            feeLedger: [A.ledger],
            poolManager: [A.manager],
            launchpadId: [1n],
            markets: [A.vault, A.quote, poolId],
          },
          name,
        );
        if (name === "buildParams") {
          const config = args[2],
            n = coder.decode(
              [protocol.BANKR_NATIVE_CONFIG],
              config.protocolData,
            )[0];
          const p = blankObject(iface.getFunction(name)!.outputs[0]);
          Object.assign(p, {
            name: config.name,
            symbol: config.symbol,
            metadataUri: config.metadataURI,
            salt: keccak256(
              coder.encode(["address", "bytes32"], [args[0], config.salt]),
            ),
            quote: args[1],
            totalSupply: config.maxSupply,
            expectedStartTick: n.expectedStartTick,
            deadline: config.deadline,
            curveId: n.curveId,
            feeRecipients: [{ recipient: args[0], shareBps: 10000 }],
            allowOpenCodeFeeRecipients: true,
            vestingRecipient: args[0],
            allowCodeVestingRecipient: true,
            extraAllocations: [
              {
                recipient: args[0],
                amount: config.maxSupply - n.poolShares,
                cliff: 0,
                duration: 0,
                push: false,
              },
            ],
            launchpadId: 1,
            operatorPayeesHash: n.operatorPayeesHash,
            authorization: {
              nonce: n.authorization.nonce,
              deadline: n.authorization.deadline,
              signature: n.authorization.signature,
            },
            priceAttestation: {
              priceUsdE18: n.priceAttestation.priceUsdE18,
              observedAt: n.priceAttestation.observedAt,
              expiresAt: n.priceAttestation.expiresAt,
              signature: n.priceAttestation.signature,
            },
          });
          Object.assign(recordValue(p.econ), {
            buy: {
              startPips: n.buyFeePips,
              steadyPips: n.buyFeePips,
              decaySecs: 0,
            },
            sell: {
              startPips: n.sellFeePips,
              steadyPips: n.sellFeePips,
              decaySecs: 0,
            },
            holdersBps: n.holdersBps,
            autoLpBps: n.autoLpBps,
          });
          values = [p];
        }
      } else if (kind === "executor") {
        if (name === "validateRoute") {
          if (options.rejectHook) throw new Error("executor rejected hook");
          values = [];
        } else values = fixtureValue({ manager: [A.manager] }, name);
      } else if (kind === "native") {
        values = fixtureValue(
          {
            settings: [A.settings],
            launchpadRegistry: [A.registry],
            paused: [!!options.paused],
            launchGated: [!!options.gated],
            hook: [A.hook],
            ledger: [A.ledger],
            poolManager: [A.manager],
            poolOf: [options.unregistered ? ZeroHash : poolId, pool],
            launcherOf: [A.adapter],
            holderRewardsDeployer: [A.deployer],
            computeTokenAddress: [A.token],
            computeVestingEscrow: [A.escrow],
            hashLaunchTerms: [id("launch authorization terms")],
          },
          name,
        );
        if (name === "computeTokenAddress") {
          assert.equal(args[0].toLowerCase(), A.adapter);
          assert.equal(
            args[1],
            keccak256(
              coder.encode(["address", "bytes32"], [A.vault, draft().salt]),
            ),
          );
        }
      } else if (kind === "settings") {
        if (name === "padConfig") {
          const p = blankObject(iface.getFunction(name)!.outputs[0]);
          const ranges = Array.from({ length: 19 }, () => ({
            min: 0n,
            max: 10000n,
            dflt: 0n,
          }));
          ranges[0] = { min: 1n, max: 100000n, dflt: 20000n };
          ranges[1] = ranges[0];
          ranges[13] = { min: 1000n, max: 1000000n, dflt: 1000n };
          ranges[18] = { min: 1000n, max: 100000n, dflt: 20000n };
          p.ranges = ranges;
          p.flags = 3n;
          values = [p];
        } else if (name === "limits")
          values = [
            Array.from({ length: 19 }, () => ({ min: 0n, max: 1000000n })),
          ];
        else if (name === "quoteTerms")
          values = [
            {
              ...blankObject(iface.getFunction(name)!.outputs[0]),
              allowed: true,
              mode: 1,
              decimals: 6,
              compoundFloor: 10n,
              compoundCap: 100n,
            },
          ];
        else if (name === "padQuoteTerms")
          values = [
            {
              ...blankObject(iface.getFunction(name)!.outputs[0]),
              allowed: true,
            },
          ];
        else if (name === "resolve") {
          assert.equal(args[0].toLowerCase(), A.adapter);
          assert.equal(args[1], 0n);
          termsCalls.push(args[2]);
          assert.equal(args[2].extraAllocations[0][4], false);
          values = [
            blankObject(iface.getFunction(name)!.outputs[0]),
            termsHash,
            A.other,
            blank(iface.getFunction(name)!.outputs[3]),
          ];
        } else
          values = fixtureValue(
            {
              allowedFlags: [255n],
              isQuoteAllowed: [true],
              startTickBounds: [-300000, -250000],
            },
            name,
          );
      } else if (kind === "registry") {
        values = fixtureValue(
          {
            getLaunchpad: [
              {
                ...blankObject(iface.getFunction(name)!.outputs[0]),
                operator: A.account,
                signer: options.authRequired ? A.other : ZeroAddress,
              },
            ],
            launchpadCount: [1n],
            registrationBondWei: [123n],
            hashLaunchAuthorization: [id("authorization digest")],
          },
          name,
        );
      } else if (kind === "token") {
        values = fixtureValue(
          {
            factory: [A.native],
            rewardHook: [A.tracker],
            tradingStart: [options.tradingStart ?? 0],
            balanceLimitEnd: [options.capEnd ?? 0],
            balanceOf: [options.balance ?? W],
            decimals: [key === "quote" || key === "oldBnkr" ? 6 : 18],
            symbol: [key!.toUpperCase()],
            name: [`${key} token`],
          },
          name,
        );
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
      } else if (kind === "deployer")
        values = fixtureValue(
          { factory: [A.native], distributorOfToken: [A.tracker] },
          name,
        );
      else if (kind === "tracker") {
        const legs = options.legs ?? [W, 2n * Q, 3n * W];
        if (name === "rewardExcluded")
          values = [
            [A.manager, A.vault].includes(args[0].toLowerCase()) ||
              (!!options.excluded && args[0].toLowerCase() === A.account),
          ];
        else if (name === "assetOf")
          values = [[A.token, A.quote, A.bnkr][Number(args[0])]];
        else if (name === "earned") values = [legs[Number(args[0])]];
        else
          values = fixtureValue(
            {
              token: [A.token],
              quote: [A.quote],
              feeLedger: [A.ledger],
              poolId: [poolId],
              bnkrEpoch: [options.past ? 1n : 0n, ZeroAddress],
              pastBnkr: [A.oldBnkr, 5n * Q, 5n * Q],
            },
            name,
          );
      } else if (kind === "manager")
        values = [
          Array.from({ length: args[0].length }, (_, i) =>
            toBeHex(
              i % 2 === 0 ? 1n << 96n : options.zeroLiquidity ? 0n : 10n,
              32,
            ),
          ),
        ];
      assert(values !== undefined, `Unhandled fixture ${key}.${name}`);
      return iface.encodeFunctionResult(name, values);
    },
    calls,
  };
  return testDouble<AbstractProvider>(provider) as AbstractProvider &
    typeof provider;
}

test("Bankr request accepts exact raw amounts and refuses external configuration or unsupported economics", () => {
  const parsed = protocol.parseBankrPrepareRequest(request(), manifest);
  assert.equal(parsed.launch.seedShares, (200n * W).toString());
  assert.equal(parsed.bankr.poolShares, (100n * W).toString());
  for (const change of [
    (b: { rpc: string }) => (b.rpc = "https://example.invalid"),
    (b: { factory: string }) => (b.factory = A.other),
    (b: { chainId: number }) => (b.chainId = 8453),
    (b: { launch: { maxSupply: string } }) => (b.launch.maxSupply = "1"),
    (b: { bankr: { poolShares: string } }) => (b.bankr.poolShares = "0"),
    (b: { bankr: { extraAllocations: never[] } }) =>
      (b.bankr.extraAllocations = []),
    (b: { bankr: { antiSnipe: boolean } }) => (b.bankr.antiSnipe = true),
    (b: { bankr: { holdersBps: number } }) => (b.bankr.holdersBps = 10000),
    (b: { bankr: { holdersBps: number; autoLpBps: number } }) => {
      b.bankr.holdersBps = 9000;
      b.bankr.autoLpBps = 1000;
    },
    (b: { bankr: { buyFeePips: number } }) => (b.bankr.buyFeePips = 100001),
    (b: { bankr: { buyFeePips: number } }) => (b.bankr.buyFeePips = 0),
    (b: { bankr: { expectedStartTick: number } }) =>
      (b.bankr.expectedStartTick = -123),
    (b: { launch: { quoteBudget: string } }) => {
      b.launch.quoteBudget = "1";
    },
    (b: { bankr: { startFdvUsd: string; expectedStartTick: number } }) => {
      b.bankr.startFdvUsd = "10000";
      b.bankr.expectedStartTick = -260000;
    },
  ]) {
    const invalid = request();
    change(invalid);
    assert.throws(
      () => protocol.parseBankrPrepareRequest(invalid, manifest),
      protocol.BankrInputError,
    );
  }
});

test("Native read-only planner resolves real ABI terms, creator-scoped salt, native FDV default and exact allocation", async () => {
  const reader = rpc({ planning: true });
  const report = await server.prepareBankrLaunch(
    testDouble<import("ethers").AbstractProvider>(reader),
    manifest,
    request(),
  );
  assert.equal(report.planStatus, "resolved-not-simulated");
  assert.equal(report.readyForSubmission, false);
  assert.equal(report.broadcast, false);
  assert.equal(report.fullCreationSimulation, false);
  assert.deepEqual(report.blockers, []);
  assert.equal(
    recordValue(recordValue(report.preflight).startPlacement).source,
    "native-pad-default",
  );
  assert.equal(
    recordValue(recordValue(report.preflight).startPlacement).targetFdvUsd,
    20000,
  );
  const tick = recordValue(recordValue(report.preflight).startPlacement).tick;
  assert(typeof tick === "number");
  assert.equal(tick % 200, -0);
  const allocation = recordValue(
    arrayValue(recordValue(report.nativeParams).extraAllocations)[0],
  );
  assert.equal(allocation.amount, 900n * W);
  assert.equal(stringValue(allocation.recipient).toLowerCase(), A.vault);
  const plan = protocol.decodeBankrPlanResponse(
    JSON.parse(protocol.bankrJson(report)),
    context(reader),
    draft(),
    draft().salt,
  );
  assert.equal(plan.predictedToken.toLowerCase(), A.token);
  assert.equal(plan.nativeValue, 0n);
  assert.equal(plan.launchConfig.seedShares, 200n * W);
  const config = coder.decode(
    [protocol.BANKR_NATIVE_CONFIG],
    plan.launchConfig.protocolData,
  )[0];
  assert.equal(config.expectedTermsHash, termsHash);
  assert.equal(config.expectedToken.toLowerCase(), A.token);
  const termsType = interfaces.settings.getFunction("payeesOf")!.outputs[0];
  assert.equal(
    config.operatorPayeesHash,
    keccak256(
      coder.encode(
        [termsType],
        [
          {
            payees: [],
            steadySharesWad: [],
            decay: { on: false, autoLpBps: 0, sharesWad: [] },
          },
        ],
      ),
    ),
  );
  assert(termsCalls.length >= 2);
});

test("Native policy gates and missing authorization survive hydration as blockers", async () => {
  const report = await server.prepareBankrLaunch(
    rpc({ planning: true, paused: true, gated: true, authRequired: true }),
    manifest,
    request(),
  );
  const plan = protocol.decodeBankrPlanResponse(
    JSON.parse(protocol.bankrJson(report)),
    context(null),
    draft(),
    draft().salt,
  );
  assert.deepEqual(
    new Set(plan.blockers.map((x) => x.code)),
    new Set(["FACTORY_PAUSED", "LAUNCH_GATED", "AUTHORIZATION_REQUIRED"]),
  );
  assert.equal(report.planStatus, "resolved-but-blocked");
});

test("HTTP decoder binds creator, metadata, all economic fields, authorization and pinned identity", async () => {
  const report = await server.prepareBankrLaunch(
    rpc({ planning: true }),
    manifest,
    request(),
  );
  const serial = () => JSON.parse(protocol.bankrJson(report));
  for (const change of [
    (r: { creator: string }) => (r.creator = A.other),
    (r: { factory: string }) => (r.factory = A.other),
    (r: { addresses: { adapter: string } }) => (r.addresses.adapter = A.other),
    (r: { fusionConfig: { metadataURI: string } }) =>
      (r.fusionConfig.metadataURI += "changed"),
    (r: { fusionConfig: { seedShares: string } }) =>
      (r.fusionConfig.seedShares = "1"),
    (r: { resolved: { predictedToken: string } }) =>
      (r.resolved.predictedToken = A.other),
    (r: { readyForSubmission: boolean }) => (r.readyForSubmission = true),
    (r: { fullCreationSimulation: boolean }) =>
      (r.fullCreationSimulation = true),
    (r: { fusionConfig: { protocolData: BytesLike } }) => {
      const n = coder
        .decode([protocol.BANKR_NATIVE_CONFIG], r.fusionConfig.protocolData)[0]
        .toArray();
      n[3] = 1n;
      r.fusionConfig.protocolData = coder.encode(
        [protocol.BANKR_NATIVE_CONFIG],
        [n],
      );
    },
    (r: { fusionConfig: { protocolData: BytesLike } }) => {
      const n = coder
        .decode([protocol.BANKR_NATIVE_CONFIG], r.fusionConfig.protocolData)[0]
        .toArray();
      n[11] = { ...emptyAuth, signature: "0x11" };
      r.fusionConfig.protocolData = coder.encode(
        [protocol.BANKR_NATIVE_CONFIG],
        [n],
      );
    },
  ]) {
    const changed = serial();
    change(changed);
    assert.throws(() =>
      protocol.decodeBankrPlanResponse(
        changed,
        context(null),
        draft(),
        draft().salt,
      ),
    );
  }
});

test("Native USD tick placement follows official 200-grid maths, curve scale and bound refusal", async () => {
  const common = {
    padId: 1,
    quote: A.quote,
    cap: 1000n * W,
    quoteTerms: { allowed: true, mode: 1n },
    knobs: { startFdvUsd: { min: 1000n, max: 100000n, dflt: 20000n } },
    settings: { startTickBounds: async () => [-300000, -250000] },
    opts: { blockTag: 42 },
  };
  const normal = await planner.placeStartTick({ bankr: {} }, common);
  const degen = await planner.placeStartTick(
    { bankr: { curveId: "1" } },
    common,
  );
  assert.equal(normal.targetFdvUsd, 20000);
  assert.equal(degen.targetFdvUsd, 5000);
  assert(degen.tick < normal.tick);
  assert.equal(
    normal.tick,
    Math.floor((-250000 - Math.log(5) / Math.log(1.0001)) / 200) * 200,
  );
  await assert.rejects(
    planner.placeStartTick({ bankr: { startFdvUsd: "100001" } }, common),
    /outside native/,
  );
  await assert.rejects(
    planner.placeStartTick(
      { bankr: {} },
      { ...common, quoteTerms: { allowed: false } },
    ),
    /no native USD price/,
  );
});

test("Browser Bankr preparation rechecks native prediction and resolved terms at the plan block", async (t) => {
  const report = await server.prepareBankrLaunch(
    rpc({ planning: true }),
    manifest,
    request(),
  );
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init: { credentials: unknown; body: string }) => {
      assert.equal(url, "/api/bankr/prepare");
      assert.equal(init.credentials, "same-origin");
      assert.equal(JSON.parse(init.body).launch.salt, draft().salt);
      return Response.json(JSON.parse(protocol.bankrJson(report)));
    },
  );
  const result = await venue.prepareLaunch(context(rpc()), draft());
  assert.equal(result.predictedToken.toLowerCase(), A.token);
  await assert.rejects(
    venue.prepareLaunch(
      context(
        rpc({
          override: (key: string, name: string) =>
            key === "native" && name === "computeTokenAddress"
              ? [A.other]
              : undefined,
        }),
      ),
      draft(),
    ),
    /token or native terms/,
  );
});

test("Bankr native route requires token/factory/pool bindings, active liquidity and executor approval", async () => {
  assert.deepEqual(
    normalize(await routes.resolveBankrAssetRoute(rpc(), manifest, A.token)),
    [pool],
  );
  for (const options of [
    { unregistered: true },
    { zeroLiquidity: true },
    { rejectHook: true },
    { capEnd: block.timestamp + 1 },
    { tradingStart: block.timestamp + 1 },
    {
      override: (key: string, name: string) =>
        key === "token" && name === "factory" ? [A.other] : undefined,
    },
    {
      override: (key: string, name: string) =>
        key === "native" && name === "poolManager" ? [A.other] : undefined,
    },
    {
      override: (key: string, name: string) =>
        key === "native" && name === "poolOf"
          ? [id("wrong pool"), pool]
          : undefined,
    },
  ])
    assert.equal(
      await routes.resolveBankrAssetRoute(rpc(options), manifest, A.token),
      null,
    );
  const otherQuote = { ...manifest, settlementToken: A.other };
  assert.equal(
    await routes.resolveBankrAssetRoute(rpc(), otherQuote, A.token),
    null,
  );
});

test("Generic eligibility admits verified native assets while an unavailable foreign suite grants no provenance", async () => {
  const foreign = {
    ...manifest,
    venue: "clanker" as const,
    contracts: {
      ...manifest.contracts,
      factory: A.foreignFactory,
      adapter: A.foreignAdapter,
      executor: A.foreignExecutor,
    },
  };
  const result = await constituent.assessConstituent(
    rpc({ foreignUnavailable: true }),
    manifest,
    A.token,
    block,
    undefined,
    [foreign],
  );
  assert.equal(result.source, "bankr-v4");
  assert.deepEqual(normalize(result.route), [pool]);
  const inKind = await constituent.assessConstituent(
    rpc(),
    manifest,
    A.token,
    block,
    [],
  );
  assert.equal(inKind.route, null);
  assert.match(present(inKind.routeReason), /in-kind/);
  await assert.rejects(
    constituent.assessConstituent(
      rpc({ capEnd: block.timestamp + 1 }),
      manifest,
      A.token,
      block,
    ),
    /wallet cap/,
  );
  await assert.rejects(
    constituent.assessConstituent(
      rpc({ reorg: true }),
      manifest,
      A.token,
      block,
    ),
    /snapshot/,
  );
});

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
  );
  assert.equal(result.source, "fusion");
  assert.equal(result.vault!.toLowerCase(), A.vault);
  const unapproved = await constituent.assessConstituent(
    rpc({ crossRegistered: true }),
    manifest,
    A.token,
    block,
    [],
  );
  assert.equal(unapproved.source, "bankr-v4");
  assert.equal(unapproved.vault, undefined);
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
    constituent.assessConstituent(rpc(), stock, A.token, block),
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
  );
  assert.equal(good.source, "stock");
  assert.deepEqual(good.pricingPool, pool);
  const inKind = await constituent.assessConstituent(
    rpc(),
    reviewed,
    A.token,
    block,
    [],
  );
  assert.equal(inKind.route, null);
  assert.deepEqual(inKind.pricingPool, pool);
  const denied = await constituent.assessConstituent(
    rpc({ rejectHook: true }),
    reviewed,
    A.token,
    block,
  );
  assert.equal(denied.route, null);
  assert.equal(denied.pricingPool, undefined);
  await assert.rejects(
    constituent.assessConstituent(
      rpc(),
      { ...reviewed, assets: [{ ...reviewed.assets[0], issuer: "" }] },
      A.token,
      block,
    ),
    /issuer/,
  );
});

test("Bankr holder rewards preserve token-specific decimals and previously earned rewards with zero current balance", async () => {
  const result = await venue.readRewards!(
    context(rpc({ registered: true, balance: 0n })),
    A.token,
    block,
  );
  assert.equal(result.eligible, false);
  assert.equal(result.rewards.length, 3);
  assert.equal(holderRewardClaimBlocker("bankr", result), undefined);
  const quote = result.rewards.find(
    (r: { token: { address: string } }) =>
      r.token.address.toLowerCase() === A.quote,
  );
  assert.equal(quote!.token.decimals, 6);
  assert.equal(quote!.amount, 2n * Q);
  assert.equal(
    result.rewards.find(
      (r: { token: { address: string } }) =>
        r.token.address.toLowerCase() === A.bnkr,
    )!.token.decimals,
    18,
  );
  const call = await venue.rewardClaim!(
    context(rpc({ registered: true, balance: 0n })),
    A.token,
  );
  assert.equal(call.to.toLowerCase(), A.tracker);
  assert.equal(call.value, 0n);
  assert.equal(interfaces.tracker.parseTransaction(call)!.name, "claim");
});

test("Closed BNKR epochs remain claimable by excluded holders and transactions pay only the connected account", async () => {
  const ctx = context(rpc({ registered: true, excluded: true, past: true }));
  const rewards = await venue.readRewards!(ctx, A.token, block);
  assert.equal(rewards.excluded, true);
  assert.equal(rewards.rewards.length, 1);
  assert.equal(rewards.rewards[0].token.address.toLowerCase(), A.oldBnkr);
  assert.equal(rewards.rewards[0].token.decimals, 6);
  assert.equal(rewards.rewards[0].amount, 5n * Q);
  assert.equal(holderRewardClaimBlocker("bankr", rewards), undefined);
  const call = await venue.rewardClaim!(ctx, A.token),
    parsed = interfaces.tracker.parseTransaction(call);
  assert.equal(parsed!.name, "claimPastBnkr");
  assert.equal(parsed!.args[0].toLowerCase(), A.account);
  assert.equal(parsed!.args[1], 0n);
  await assert.rejects(
    venue.rewardClaim!(
      context(rpc({ registered: true, excluded: true })),
      A.token,
    ),
    /No payable/,
  );
});

test("Reward UI keeps unpayable Bankr open streams disabled", async () => {
  const rewards = await venue.readRewards!(
    context(rpc({ registered: true, excluded: true })),
    A.token,
    block,
  );
  assert.equal(rewards.excluded, true);
  assert.deepEqual(rewards.rewards, []);
  assert.match(
    present(holderRewardClaimBlocker("bankr", rewards)),
    /no claimable/,
  );
});

test("Reward UI preserves Clanker exclusions, disabled dividends and recipient redirects despite displayed accrual", () => {
  const accrued = {
    tracker: A.tracker,
    eligible: false,
    rewards: [
      {
        token: {
          address: A.quote,
          symbol: "QUOTE",
          name: "Quote",
          decimals: 6,
        },
        amount: Q,
      },
    ],
  };
  for (const code of [
    "DIVIDENDS_DISABLED",
    "DIVIDEND_EXCLUDED",
    "DIVIDEND_REDIRECTED",
  ])
    assert.equal(
      holderRewardClaimBlocker("clanker", {
        ...accrued,
        warnings: [{ code, message: code }],
      }),
      code,
    );
  assert.match(
    present(
      holderRewardClaimBlocker("clanker", { ...accrued, excluded: true }),
    ),
    /excludes/,
  );
  assert.equal(holderRewardClaimBlocker("clanker", accrued), undefined);
});

test("Holder claims refuse wrong native launcher, distributor binding or missing inventory exclusion", async () => {
  for (const options of [
    { registered: false },
    {
      registered: true,
      override: (k: string, n: string) =>
        k === "native" && n === "launcherOf" ? [A.other] : undefined,
    },
    {
      registered: true,
      override: (k: string, n: string) =>
        k === "tracker" && n === "token" ? [A.other] : undefined,
    },
    {
      registered: true,
      override: (k: string, n: string, args: string[]) =>
        k === "tracker" &&
        n === "rewardExcluded" &&
        args[0].toLowerCase() === A.manager
          ? [false]
          : undefined,
    },
  ])
    await assert.rejects(
      venue.rewardClaim!(context(rpc(options)), A.token),
      /registered|binding|exclusion/,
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
  );
  assert.equal(result.source, "clanker-v4");
  assert.equal(result.route, null);
  assert(result.pricingPool);
});

test("Vendored Bankr launch tuple and adapter ABI match the shipped production contract", () => {
  const source = fs.readFileSync(
    path.join(root, "../contracts/contracts/bankr/FusionBankrAdapter.sol"),
    "utf8",
  );
  const nativeConfig = source.slice(
    source.indexOf("struct NativeConfig"),
    source.indexOf("struct Market"),
  );
  const fields = [
    ...nativeConfig.matchAll(
      /\b(?:uint256|int24|uint24|uint16|bytes32|address|BankrTypes\.LaunchAuthorization|BankrTypes\.PriceAttestation)\s+(\w+);/g,
    ),
  ].map((m) => m[1]);
  assert.deepEqual(
    fields,
    ParamType.from(protocol.BANKR_NATIVE_CONFIG).components!.map((p) => p.name),
  );
  assert.equal(protocol.BANKR_NATIVE_CONFIG, planner.NATIVE_CONFIG);
  const provenance = require("./src/fusion/live/server/bankr/provenance.json");
  const sha = (file: fs.PathOrFileDescriptor) =>
    createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  for (const [file, expected] of Object.entries(provenance.hashes))
    assert.equal(
      sha(path.join(root, "src/fusion/live/server/bankr", file)),
      expected,
    );
  assert.equal(
    sha(path.join(root, "src/fusion/live/venues/bankr-published.json")),
    provenance.browserAbiSha256,
  );
});
