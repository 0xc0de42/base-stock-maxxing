import { present } from "../../../scripts/lib/values.cts";
import { addressBook, pick, fixtureValue } from "../../helpers/fixtures.cts";
import type {
  LaunchDraft,
  DeploymentManifest,
  Address,
  VenueContext,
} from "../../../frontend/src/fusion/live/types.ts";
import {
  recordValue,
  stringValue,
  arrayValue,
} from "../../helpers/assert-values.cts";
import { testDouble } from "../../helpers/test-double.cts";
type BundledModules = {
  "clanker-eligibility": typeof import("../../../frontend/src/fusion/live/venues/clanker-eligibility.ts");
  "clanker-protocol": typeof import("../../../frontend/src/fusion/live/venues/clanker-protocol.ts");
  clanker: typeof import("../../../frontend/src/fusion/live/venues/clanker.ts");
  "clanker-index": typeof import("../../../frontend/src/fusion/live/venues/clanker-index.ts");
  "clanker-limits": typeof import("../../../frontend/src/fusion/live/server/clanker-limits.ts");
};
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  AbiCoder,
  concat,
  getAddress,
  getCreate2Address,
  id,
  Interface,
  InterfaceAbi,
  keccak256,
  MaxUint256,
  toBeHex,
  ZeroAddress,
  ZeroHash,
} from "ethers";
import { BinaryLike } from "crypto";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../frontend",
);
const require = createRequire(path.join(root, "package.json"));
const Module = require("node:module");
const built = await build({
  entryPoints: [
    "venues/clanker-eligibility.ts",
    "venues/clanker-protocol.ts",
    "venues/clanker.ts",
    "venues/clanker-index.ts",
    "server/clanker-limits.ts",
  ].map((p) => path.join(root, "src/fusion/live", p)),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["ethers"],
  write: false,
  outdir: "/unused-clanker-tests",
});
function bundled<K extends keyof BundledModules>(name: K): BundledModules[K] {
  const output = built.outputFiles.find((file) =>
    file.path.endsWith(`/${name}.js`),
  );
  assert(output, `Missing bundled test module ${name}`);
  const m = new Module(path.join(root, `${name}.test.cjs`));
  m.filename = path.join(root, `${name}.test.cjs`);
  m.paths = Module._nodeModulePaths(root);
  m._compile(output.text, m.filename);
  return m.exports;
}
const protocol = bundled("clanker-protocol"),
  limits = bundled("clanker-limits"),
  venue = bundled("clanker");
const index = bundled("clanker-index");
const planner = require("./src/fusion/live/server/clanker-planner.cjs");
const A = addressBook([
  "factory",
  "implementation",
  "adapter",
  "executor",
  "guard",
  "inventory",
  "quote",
  "account",
  "vault",
  "token",
  "native",
  "hook",
  "escrow",
  "manager",
  "tracker",
  "other",
]);
const W = 10n ** 18n,
  Q = 10n ** 6n;
const manifest: DeploymentManifest = {
  schemaVersion: 1,
  venue: "clanker" as const,
  chainId: 31337,
  maxSupply: (1000n * W).toString(),
  settlementToken: A.quote,
  contracts: pick(A, [
    "factory",
    "implementation",
    "adapter",
    "executor",
    "guard",
    "inventory",
  ]),
  native: {},
};
const draft = (): LaunchDraft & {
  venueOptions: {
    buyTaxRate: bigint;
    sellTaxRate: bigint;
    dividendAllocationShare: bigint;
    minimumDividendHolding: bigint;
    antiSnipeEnabled: boolean;
    metadataEditable: boolean;
  };
} => ({
  name: "Fusion test",
  symbol: "FUSE",
  metadataURI: "ipfs://metadata-final",
  seedShares: 200n * W,
  minCreatorShares: 100n * W,
  quoteBudget: 1000n * Q,
  basket: { assets: [A.quote], amounts: [1000n * Q], routes: [[]] },
  revenue: {
    denominator: 10000,
    accumulation: 0,
    retirement: 0,
    minStrategyQuote: 0n,
  },
  mode: "inKind" as const,
  venueOptions: {
    buyTaxRate: 2_000_000n,
    sellTaxRate: 3_000_000n,
    dividendAllocationShare: 40_000_000n,
    minimumDividendHolding: W,
    antiSnipeEnabled: false,
    metadataEditable: false,
  },
});
function body(d = draft()) {
  return JSON.parse(
    protocol.clankerJson({
      creator: A.account,
      expectedFactory: A.factory,
      chainId: 31337,
      draft: d,
    }),
  );
}
function options(d = draft()) {
  return {
    version: 1,
    ...d.venueOptions,
    expectedConfigVersion: 7n,
    expectedQuoteRevision: 9n,
    expectedStartTick: -123456,
  };
}
function rawPlan(d = draft()) {
  return {
    snapshot: { number: 42, hash: id("block"), timestamp: 1_800_000_000 },
    launchConfig: {
      name: d.name,
      symbol: d.symbol,
      metadataURI: d.metadataURI,
      salt: d.salt ?? id("mined"),
      maxSupply: BigInt(manifest.maxSupply),
      seedShares: d.seedShares,
      minCreatorShares: d.minCreatorShares,
      quoteBudget: d.quoteBudget,
      deadline: d.deadline ?? 1_800_001_800n,
      protocolData: planner.encodeOptions(options(d)),
    },
    prediction: { vault: A.vault, token: A.token },
    economics: {
      requiredNativeLaunchFeeWei: 123n,
      quoteBudgetIsSufficient: "unverified",
    },
    blockers: [
      { code: "NOT_BASE", message: "Local" },
      { code: "TOKEN_ALLOWANCE", message: "Approval needed" },
      { code: "LAUNCH_NOT_SIMULATED", message: "Not simulated" },
    ],
    warnings: [],
    strategyBlockers: [
      {
        code: "ORACLE_AND_ROUTE_READINESS",
        message: "External mature V3 reference required",
      },
    ],
    optionsV5: options(d),
    native: {},
    requiredApprovals: [],
    unsignedTransaction: {
      to: A.factory,
      from: A.account,
      data: "0x",
      value: 123n,
    },
  };
}

test("Clanker request preserves raw amounts, exact metadata and fixed deployment", () => {
  const parsed = protocol.parseClankerPrepareRequest(body(), manifest);
  assert.equal(parsed.config.quoteBudget, "1000000000");
  assert.equal(parsed.config.seedShares, "200000000000000000000");
  assert.equal(parsed.config.metadataURI, "ipfs://metadata-final");
  assert.equal(
    recordValue(parsed.config.options).dividendAllocationShare,
    "40000000",
  );
  assert.equal(parsed.config.simulate, false);
  const changed = body();
  changed.creator = A.other;
  assert.notEqual(
    protocol.parseClankerPrepareRequest(changed, manifest).requestHash,
    parsed.requestHash,
  );
  changed.creator = A.account;
  changed.draft.metadataURI += "-changed";
  assert.notEqual(
    protocol.parseClankerPrepareRequest(changed, manifest).requestHash,
    parsed.requestHash,
  );
  for (const change of [
    (v: { rpc: string }) => {
      v.rpc = "http://attacker";
    },
    (v: { path: string }) => {
      v.path = "/tmp/anything";
    },
    (v: { expectedFactory: string }) => {
      v.expectedFactory = A.other;
    },
    (v: { chainId: number }) => {
      v.chainId = 8453;
    },
    (v: { draft: { quoteBudget: number } }) => {
      v.draft.quoteBudget = 1000000000;
    },
    (v: { draft: { seedShares: string } }) => {
      v.draft.seedShares = "1e22";
    },
    (v: {
      draft: {
        basket: { assets: string[]; amounts: string[]; routes: never[][] };
      };
    }) => {
      v.draft.basket.assets.push(A.quote);
      v.draft.basket.amounts.push("1");
      v.draft.basket.routes.push([]);
    },
    (v: { draft: { venueOptions: { taxDuration: number } } }) => {
      v.draft.venueOptions.taxDuration = 100;
    },
    (v: { draft: { venueOptions: { lpBps: number } } }) => {
      v.draft.venueOptions.lpBps = 1000;
    },
    (v: { draft: { venueOptions: { dividendToken: string } } }) => {
      v.draft.venueOptions.dividendToken = A.other;
    },
    (v: { draft: { venueOptions: { miningMaxIterations: number } } }) => {
      v.draft.venueOptions.miningMaxIterations = 262145;
    },
  ]) {
    const invalid = body();
    change(invalid);
    assert.throws(
      () => protocol.parseClankerPrepareRequest(invalid, manifest),
      protocol.ClankerInputError,
    );
  }
});

test("Clanker allocation constraints reject impossible reserve or unsupported dividend plans", () => {
  for (const change of [
    (v: { draft: { venueOptions: { dividendAllocationShare: string } } }) => {
      v.draft.venueOptions.dividendAllocationShare = "100000000";
    },
    (v: { draft: { venueOptions: { dividendAllocationShare: string } } }) => {
      v.draft.venueOptions.dividendAllocationShare = "0";
    },
    (v: { draft: { venueOptions: { minimumDividendHolding: string } } }) => {
      v.draft.venueOptions.minimumDividendHolding = (1001n * W).toString();
    },
    (v: { draft: { seedShares: string } }) => {
      v.draft.seedShares = (1001n * W).toString();
    },
    (v: { draft: { minCreatorShares: string; seedShares: string } }) => {
      v.draft.minCreatorShares = v.draft.seedShares;
    },
    (v: { draft: { revenue: { accumulation: number } } }) => {
      v.draft.revenue.accumulation = 1;
    },
    (v: { draft: { venueOptions: { antiSnipeEnabled: string } } }) => {
      v.draft.venueOptions.antiSnipeEnabled = "false";
    },
  ]) {
    const invalid = body();
    change(invalid);
    assert.throws(
      () => protocol.parseClankerPrepareRequest(invalid, manifest),
      protocol.ClankerInputError,
    );
  }
  const valid = body();
  valid.draft.venueOptions.dividendAllocationShare = "0";
  valid.draft.venueOptions.minimumDividendHolding = "0";
  assert.equal(
    recordValue(
      protocol.parseClankerPrepareRequest(valid, manifest).config.options,
    ).dividendAllocationShare,
    "0",
  );
  const economics = planner.deriveEconomics(1000n, 200n, 100n);
  assert.equal(economics.minimumPurchasedShares, 900n);
  assert.equal(economics.unissuedInventory, 800n);
  assert.equal(economics.collateralDenominator, 200n);
  assert.equal(economics.inventoryPurchaseCostIsAdditionalToCollateral, true);
});

test("Native fee policy is inclusive and divides only the post-protocol remainder", () => {
  const p = {
    protocolFeeConfiguration: {
      protocolTaxShare: 10_000_000n,
      minimumProtocolFeeRate: 500_000n,
      maximumProtocolFeeRate: 1_000_000n,
    },
  };
  assert.deepEqual(
    planner.feeBreakdown(2_000_000n, p, 40_000_000n).basisPoints,
    {
      total: "200.0",
      protocol: "50.0",
      vault: "90.0",
      holderDividends: "60.0",
    },
  );
  assert.throws(() => planner.feeBreakdown(400_000n, p, 0n), /protocol floor/);
});

test("HTTP plan hydration binds economic inputs, creator, metadata and native revisions", () => {
  const d = draft(),
    parsed = protocol.parseClankerPrepareRequest(body(d), manifest);
  const converted = protocol.nativePlanFromClankerPlanner(
    rawPlan(d),
    manifest,
    parsed,
  );
  assert.equal(converted.blockers.length, 0);
  assert(
    converted.warnings.some(
      (i: { code: string }) => i.code === "LOCAL_MOCK_ONLY",
    ),
  );
  assert(
    converted.warnings.some(
      (i: { code: string }) => i.code === "ORACLE_AND_ROUTE_READINESS",
    ),
  );
  assert.equal(
    recordValue(recordValue(converted.details).economics)
      .quoteBudgetIsSufficient,
    "unverified",
  );
  assert.equal(converted.details!.fullCreationSimulationRequired, true);
  const serial = () => JSON.parse(protocol.clankerJson(converted));
  const hydrated = protocol.hydrateClankerPlan(
    serial(),
    manifest,
    A.account,
    d,
  );
  assert.equal(hydrated.launchConfig.quoteBudget, 1000n * Q);
  assert.equal(hydrated.nativeValue, 123n);
  for (const change of [
    (p: { creator: string }) => {
      p.creator = A.other;
    },
    (p: { factory: string }) => {
      p.factory = A.other;
    },
    (p: { launchConfig: { metadataURI: string } }) => {
      p.launchConfig.metadataURI += "changed";
    },
    (p: { launchConfig: { quoteBudget: string } }) => {
      p.launchConfig.quoteBudget = "1";
    },
    (p: { launchConfig: { seedShares: string } }) => {
      p.launchConfig.seedShares = "1";
    },
    (p: { launchConfig: { maxSupply: string } }) => {
      p.launchConfig.maxSupply = "1";
    },
    (p: { launchConfig: { protocolData: string } }) => {
      p.launchConfig.protocolData = "0x";
    },
    (p: { launchConfig: { protocolData: string } }) => {
      p.launchConfig.protocolData = planner.encodeOptions({
        ...options(),
        buyTaxRate: 1n,
      });
    },
    (p: { launchConfig: { deadline: string } }) => {
      p.launchConfig.deadline = "1800005000";
    },
  ]) {
    const invalid = serial();
    change(invalid);
    assert.throws(() =>
      protocol.hydrateClankerPlan(invalid, manifest, A.account, d),
    );
  }
  const pinned = { ...d, salt: id("other salt") };
  assert.throws(
    () => protocol.hydrateClankerPlan(serial(), manifest, A.account, pinned),
    /chosen salt/,
  );
  assert.throws(
    () =>
      protocol.hydrateClankerPlan(serial(), manifest, A.account, {
        ...d,
        venueOptions: { ...d.venueOptions, expectedQuoteRevision: "8" },
      }),
    /QuoteRevision/,
  );
  const blocked = rawPlan();
  blocked.blockers.push({ code: "STALE_REQUEST", message: "Policy changed" });
  assert.deepEqual(
    protocol
      .nativePlanFromClankerPlanner(blocked, manifest, parsed)
      .blockers.map((i) => i.code),
    ["STALE_REQUEST"],
  );
});

test("Native salt scopes bind creator-specific clones and exactly match CREATE2", () => {
  const cloneHash = keccak256(
    concat([
      "0x3d602d80600a3d3981f3363d3d373d3d3d363d73",
      A.implementation,
      "0x5af43d82803e903d91602b57fd5bf3",
    ]),
  );
  const abi = AbiCoder.defaultAbiCoder();
  for (const creator of [A.account, A.other, A.quote])
    for (const n of [0n, 1n, 2n, 255n, 65535n, (1n << 128n) + 3n, MaxUint256]) {
      const salt = toBeHex(n, 32),
        cloneSalt = keccak256(
          abi.encode(["address", "bytes32"], [creator, salt]),
        );
      const vault = planner.predictVaultLocal(
        A.factory,
        A.implementation,
        creator,
        salt,
      );
      assert.equal(
        vault.toLowerCase(),
        getCreate2Address(A.factory, cloneSalt, cloneHash).toLowerCase(),
      );
      const nativeSalt = keccak256(
        abi.encode(["address", "bytes32"], [vault, salt]),
      );
      assert.equal(planner.nativeCreatorSalt(vault, salt), nativeSalt);
      assert.equal(
        planner.scopedSalt(A.adapter, vault, salt),
        keccak256(abi.encode(["address", "bytes32"], [A.adapter, nativeSalt])),
      );
    }
  const one = planner.predictVaultLocal(
    A.factory,
    A.implementation,
    A.account,
    ZeroHash,
  );
  const two = planner.predictVaultLocal(
    A.factory,
    A.implementation,
    A.other,
    ZeroHash,
  );
  assert.notEqual(
    planner.scopedSalt(A.adapter, one, ZeroHash),
    planner.scopedSalt(A.adapter, two, ZeroHash),
  );
});

test("Vendored read-only planner and fixed ABI match the reviewed contract package", () => {
  const provenance = require("./src/fusion/live/server/clanker-planner-provenance.json");
  const source = fs.readFileSync(
    path.join(root, "src/fusion/live/server/clanker-planner.cjs"),
    "utf8",
  );
  const sha = (text: BinaryLike) =>
    createHash("sha256").update(text).digest("hex");
  assert.equal(sha(source), provenance.vendoredSha256);
  const buildPlanBody = (text: string) =>
    text.slice(
      text.indexOf("async function buildPlan("),
      text.indexOf("\n}\n", text.indexOf("async function buildPlan(")) + 3,
    );
  assert.equal(sha(buildPlanBody(source)), provenance.buildPlanSha256);
  const candidates = [
    path.resolve(root, "../scripts/contracts/plan-clanker.cjs"),
  ];
  const paired = candidates.find((p) => fs.existsSync(p));
  assert(paired, "Paired CLI planner must exist at its maintained location");
  if (paired) {
    const original = fs.readFileSync(paired, "utf8");
    assert.equal(sha(original), provenance.sourceSha256);
    assert.equal(buildPlanBody(source), buildPlanBody(original));
  }
  const abis = require("./src/fusion/live/server/clanker-planner-abis.json");
  const routeAbis = require("./src/fusion/live/venues/clanker-route-abis.json");
  for (const [group, base] of [
    ["factory", "IClankerV5Factory"],
    ["hook", "IClankerV5Hook"],
  ])
    for (const fragment of routeAbis[group])
      assert.deepEqual(
        fragment,
        abis[base].find((f: { name?: string }) => f.name === fragment.name),
      );
  const native = new Interface(abis.IClankerV5Factory);
  assert.equal(
    native.getFunction("createLaunchAndBuy")!.selector,
    "0x527abb34",
  );
  assert.equal(
    new Interface(abis.IClankerFeeEscrow).getFunction("claimFor")!.selector,
    "0xb4ba9e11",
  );
  assert.doesNotMatch(
    source,
    /new ethers\.Wallet|\.sendTransaction\(|\.getSigner\(|eth_sendRawTransaction|require\(['"]node:fs/,
  );
});

test("Preparation admission has concurrency, rate, body size, origin and stalled-stream bounds", async () => {
  const gate = limits.createClankerLimiter();
  const release = gate.acquire("client", 100_000);
  assert.throws(() => gate.acquire("another", 100_000), /running/);
  release();
  release();
  for (let i = 0; i < 7; i++) gate.acquire("client", 100_000)();
  assert.throws(() => gate.acquire("client", 100_000), /Too many/);
  gate.acquire("client", 160_001)();
  const request = (body: string, headers = {}) =>
    new Request("https://fusion.test/api/clanker/prepare", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  assert.deepEqual(await limits.readClankerJson(request('{"ok":true}')), {
    ok: true,
  });
  await assert.rejects(
    () =>
      limits.readClankerJson(request("{}", { origin: "https://other.test" })),
    /Cross-origin/,
  );
  await assert.rejects(
    () =>
      limits.readClankerJson(request("{}", { "content-type": "text/plain" })),
    /application\/json/,
  );
  await assert.rejects(
    () => limits.readClankerJson(request("12345"), 4),
    /too large/,
  );
  await assert.rejects(
    () => limits.readClankerJson(request("{")),
    /Invalid JSON/,
  );
  const stream = new ReadableStream({ start() {} });
  const stalled = new Request("https://fusion.test/api/clanker/prepare", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  });
  await assert.rejects(
    () => limits.readClankerJson(stalled, 100, 15),
    /timed out/,
  );
});

function rewardFixture(
  changes: {
    receiver?: (string | undefined) | string;
    userExcluded?: boolean | undefined;
    owner?: string | undefined;
    token?: string | undefined;
    reward?: string | undefined;
    manager?: string | undefined;
    mandatory?: boolean | undefined;
    inventoryExcluded?: boolean | undefined;
    registered?: boolean | undefined;
    bindingVault?: string | undefined;
    claimable?: bigint | undefined;
    enabled?: boolean;
    tracker?: string;
  } = {},
) {
  const state = {
    registered: true,
    vault: A.vault,
    bindingVault: A.vault,
    enabled: true,
    tracker: A.tracker,
    owner: A.native,
    token: A.token,
    quote: A.quote,
    reward: A.quote,
    manager: A.manager,
    mandatory: true,
    inventoryExcluded: true,
    userExcluded: false,
    minimum: W,
    held: 2n * W,
    claimable: 1234567n,
    receiver: A.account,
    owed: 7654321n,
    ...changes,
  };
  const contracts = new Map(),
    calls: { blockTag: unknown; to: string }[] = [],
    block = { number: 42, hash: id("block"), timestamp: 1_800_000_000 };
  const add = (
    target: string,
    abi: InterfaceAbi,
    values: {
      vaultOf?: () => string;
      isVault?: () => boolean;
      bindings?: () => string[];
      nativeFactory?: () => string;
      nativeHook?: () => string;
      nativeFeeEscrow?: () => string;
      poolManager?: (() => string) | (() => string);
      isLaunchToken?: () => boolean;
      factory?: () => string;
      dividendsEnabled?: () => boolean;
      dividend?: () => string;
      balanceOf?: () => bigint;
      owner?: () => string;
      taxToken?: () => string;
      quoteToken?: () => string;
      rewardToken?: () => string;
      hook?: () => string;
      feeEscrow?: () => string;
      mandatoryExclusion?: () => boolean;
      excludedFromDividends?: (args: string[]) => boolean;
      minimumDividendHolding?: () => bigint;
      withdrawableDividendOf?: () => bigint;
      receiverOf?: () => string;
      decimals?: () => bigint;
      symbol?: () => string;
      name?: () => string;
      owed?: (args: string[]) => bigint;
    },
  ) =>
    contracts.set(target.toLowerCase(), {
      interface: new Interface(abi),
      values,
    });
  add(
    A.factory,
    [
      "function vaultOf(address) view returns(address)",
      "function isVault(address) view returns(bool)",
    ],
    { vaultOf: () => state.vault, isVault: () => true },
  );
  add(
    A.adapter,
    [
      "function bindings(address) view returns(address vault,address quote,bytes32 poolId)",
      "function nativeFactory() view returns(address)",
      "function nativeHook() view returns(address)",
      "function nativeFeeEscrow() view returns(address)",
      "function poolManager() view returns(address)",
    ],
    {
      bindings: () => [state.bindingVault, A.quote, ZeroHash],
      nativeFactory: () => A.native,
      nativeHook: () => A.hook,
      nativeFeeEscrow: () => A.escrow,
      poolManager: () => A.manager,
    },
  );
  add(A.native, ["function isLaunchToken(address) view returns(bool)"], {
    isLaunchToken: () => state.registered,
  });
  add(
    A.token,
    [
      "function factory() view returns(address)",
      "function dividendsEnabled() view returns(bool)",
      "function dividend() view returns(address)",
      "function balanceOf(address) view returns(uint256)",
    ],
    {
      factory: () => A.native,
      dividendsEnabled: () => state.enabled,
      dividend: () => state.tracker,
      balanceOf: () => state.held,
    },
  );
  const trackerAbi = [
    "function owner() view returns(address)",
    "function taxToken() view returns(address)",
    "function quoteToken() view returns(address)",
    "function rewardToken() view returns(address)",
    "function hook() view returns(address)",
    "function feeEscrow() view returns(address)",
    "function poolManager() view returns(address)",
    "function mandatoryExclusion(address) view returns(bool)",
    "function excludedFromDividends(address) view returns(bool)",
    "function minimumDividendHolding() view returns(uint256)",
    "function withdrawableDividendOf(address) view returns(uint256)",
    "function receiverOf(address) view returns(address)",
    "function withdrawDividendsFor(address,bool) returns(bool)",
  ];
  add(A.tracker, trackerAbi, {
    owner: () => state.owner,
    taxToken: () => state.token,
    quoteToken: () => state.quote,
    rewardToken: () => state.reward,
    hook: () => A.hook,
    feeEscrow: () => A.escrow,
    poolManager: () => state.manager,
    mandatoryExclusion: () => state.mandatory,
    excludedFromDividends: (args: string[]) =>
      args[0].toLowerCase() === A.manager.toLowerCase()
        ? state.inventoryExcluded
        : state.userExcluded,
    minimumDividendHolding: () => state.minimum,
    withdrawableDividendOf: () => state.claimable,
    receiverOf: () => state.receiver,
  });
  add(
    A.quote,
    [
      "function decimals() view returns(uint8)",
      "function symbol() view returns(string)",
      "function name() view returns(string)",
    ],
    { decimals: () => 6n, symbol: () => "USDC", name: () => "USD Coin" },
  );
  add(A.escrow, ["function owed(address,address) view returns(uint256)"], {
    owed: (args: string[]) => {
      assert.equal(args[0].toLowerCase(), A.vault);
      assert.equal(args[1].toLowerCase(), A.quote);
      return state.owed;
    },
  });
  const provider = {
    getBlock: async (tag: string | number) => {
      assert(tag === "latest" || tag === 42);
      return block;
    },
    getCode: async (target: string, tag: number) => {
      assert.equal(tag, 42);
      return "0x01";
    },
    call: async (tx: { blockTag: unknown; to: string }) => {
      calls.push(tx);
      assert.equal(tx.blockTag, 42);
      const c = contracts.get(tx.to.toLowerCase());
      assert(c, `Unexpected target ${tx.to}`);
      const parsed = c.interface.parseTransaction(tx);
      assert(parsed);
      const value = c.values[parsed.name](parsed.args);
      return c.interface.encodeFunctionResult(
        parsed.fragment,
        parsed.fragment.outputs.length > 1 ? value : [value],
      );
    },
  };
  return {
    context: {
      provider: testDouble<import("ethers").AbstractProvider>(provider),
      manifest,
      account: A.account,
      block,
    },
    state,
    calls,
    trackerInterface: new Interface(trackerAbi),
  };
}

test("Native rewards read six-decimal assets and encode only the wallet's real claim", async () => {
  const f = rewardFixture();
  const rewards = await venue.clankerVenue.readRewards(f.context, A.token);
  assert.equal(rewards.rewards[0].token.decimals, 6);
  assert.equal(rewards.rewards[0].amount, 1234567n);
  assert.equal(rewards.eligible, true);
  const call = await venue.clankerVenue.rewardClaim(f.context, A.token);
  assert.equal(call.to.toLowerCase(), A.tracker);
  assert.equal(call.value, 0n);
  const decoded = f.trackerInterface.parseTransaction(call);
  assert.equal(decoded!.name, "withdrawDividendsFor");
  assert.equal(decoded!.args[0].toLowerCase(), A.account);
  assert.equal(decoded!.args[1], false);
  assert.equal(
    await venue.readClankerEscrowRevenue(f.context, A.token),
    7654321n,
  );
  f.state.held = 0n;
  assert.equal(
    (await venue.clankerVenue.readRewards(f.context, A.token)).eligible,
    false,
  );
  assert.equal(
    (await venue.clankerVenue.rewardClaim(f.context, A.token)).to.toLowerCase(),
    A.tracker,
    "Past earnings remain claimable below the eligibility threshold",
  );
});

test("Rewards fail closed for redirected payout, excluded wallet, forged tracker or unregistered token", async () => {
  for (const changes of [
    { receiver: A.other },
    { userExcluded: true },
    { owner: A.other },
    { token: A.other },
    { reward: A.other },
    { manager: A.other },
    { mandatory: false },
    { inventoryExcluded: false },
    { registered: false },
    { bindingVault: A.other },
    { claimable: 0n },
  ]) {
    const f = rewardFixture(changes);
    await assert.rejects(() =>
      venue.clankerVenue.rewardClaim(f.context, A.token),
    );
  }
  const redirect = rewardFixture({ receiver: A.other });
  assert(
    (
      await venue.clankerVenue.readRewards(redirect.context, A.token)
    ).warnings!.some((w: { code: string }) => w.code === "DIVIDEND_REDIRECTED"),
  );
  const disabled = rewardFixture({ enabled: false, tracker: ZeroAddress });
  assert.equal(
    (await venue.clankerVenue.readRewards(disabled.context, A.token)).rewards
      .length,
    0,
  );
  await assert.rejects(() =>
    venue.clankerVenue.rewardClaim(disabled.context, A.token),
  );
});

const baseV5Row = {
  contract_address: A.token,
  chain_id: 8453,
  type: "clanker_tax",
  factory_address: "0x572e88d3cd7f23e4241eb6cedd96667271bf09a0",
  name: "Token",
  symbol: "TOK",
};

const baseV4Row = {
  ...baseV5Row,
  contract_address: A.quote,
  type: "clanker_v4",
  factory_address: "0xe85a59c628f7d27878aceb4bf3b35733630083a9",
};

// Representative addresses returned by the Base index, including TANK's V3 presale
// which the index attributes to the emitting V3 factory.
const historicalRows = [
  [
    "v0",
    "proxy",
    "0x250c9FB2b411B48273f69879007803790A6AeA47",
    "0x155EBEe725DFE3d5544b57d2Ee2c580F8c7502D4",
  ],
  [
    "v1",
    "clanker",
    "0x9B84fcE5Dcd9a38d2D01d5D72373F6b6b067c3e1",
    "0x30B2A083ca5663B5aA3Dad4beCAfaDbED737b253",
  ],
  [
    "v2",
    "clanker_v2",
    "0x732560fa1d1A76350b1A500155BA978031B53833",
    "0x3627291630Aa85E40d4FCd4C5018cd9685f96C1b",
  ],
  [
    "v3",
    "clanker_v3",
    "0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E",
    "0x3dfc9Bd69149CF682Bb2558f88D735Baab6CeCFA",
  ],
  [
    "v3.1",
    "clanker_v3_1",
    "0x2A787b2362021cC3eEa3C24C4748a6cD5B687382",
    "0x9de254F002e997dFC19548BC34B4EE60aa83be0a",
  ],
].map(([version, type, factory_address, contract_address]) => ({
  version,
  row: { chain_id: 8453, type, factory_address, contract_address },
}));

test("Legacy factory/type pairs survive recent, trending, text search and exact address lookup", async (context) => {
  const byToken = new Map(
    historicalRows.map(({ row }) => [row.contract_address, row]),
  );
  const all = historicalRows.map(({ row }) => row);
  context.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/market")) return Response.json({ market: null });
    assert.equal(searchParams.get("chainId"), "8453");
    assert.equal(searchParams.get("type"), "all");
    const row = byToken.get(searchParams.get("q") ?? "");
    return Response.json({ data: row ? [row] : all, cursor: null });
  });
  for (const options of [{ recent: true }, { trending: true }, {}]) {
    const page = await index.searchClankerAssets("historical", options);
    assert.deepEqual(
      page.assets.map((a) => a.version),
      historicalRows.map((r) => r.version),
    );
  }
  for (const { version, row } of historicalRows) {
    assert.equal(
      (await index.readClankerLaunchEnrichment(
        getAddress(row.contract_address),
      ))!.version,
      version,
    );
    assert.equal(
      index.decodeClankerIndexedAsset({
        ...row,
        factory_address: baseV4Row.factory_address,
      }),
      null,
    );
    assert.equal(
      index.decodeClankerIndexedAsset({ ...row, chain_id: 1 }),
      null,
    );
    const hash = id("deployment");
    assert.equal(
      index.decodeClankerIndexedAsset({ ...row, tx_hash: hash })!.txHash,
      hash,
    );
    assert.equal(
      index.decodeClankerIndexedAsset({ ...row, tx_hash: "0xbad" })!.txHash,
      null,
    );
  }
  assert.equal(
    index.decodeClankerIndexedAsset({
      ...baseV5Row,
      type: "clanker_v3_presale",
      factory_address: "0x71cDc0bDF30F5601fb0ac80Cf1d20B771342C035",
    })!.version,
    "v3 presale",
  );
});

test("Clanker public index validates Base V4 and V5 rows and keeps missing or stale market values unknown", () => {
  const row = index.decodeClankerIndexedAsset({
    ...baseV5Row,
    image: "javascript:bad",
  });
  assert.equal(row!.version, "v5");
  assert.equal(index.decodeClankerIndexedAsset(baseV4Row)!.version, "v4");
  assert.equal(
    index.decodeClankerIndexedAsset({ ...baseV4Row, type: "clanker_tax" }),
    null,
  );
  assert.equal(row!.token.toLowerCase(), A.token);
  assert.equal(row!.priceUsd, null);
  assert.equal(row!.volume24hUsd, null);
  assert.equal(row!.imageURL, null);
  for (const overrides of [
    { chain_id: 1 },
    { contract_address: ZeroAddress },
    { type: "clanker_v3" },
    { type: "clanker_v4" },
    { type: undefined },
    { factory_address: A.factory },
    { factory_address: undefined, version: "v5" },
  ]) {
    assert.equal(
      index.decodeClankerIndexedAsset({ ...baseV5Row, ...overrides }),
      null,
    );
  }
  const now = Date.now(),
    market = {
      priceUsd: 0.01,
      marketCap: 1000,
      volume24h: 42,
      marketDataUpdatedAt: new Date(now).toISOString(),
    };
  assert.equal(index.decodeClankerMarket({ market }, now).volume24hUsd, 42);
  assert.equal(
    index.decodeClankerMarket(
      { market: { ...market, volume24h: undefined } },
      now,
    ).volume24hUsd,
    null,
  );
  assert.equal(
    index.decodeClankerMarket(
      {
        market: {
          ...market,
          marketDataUpdatedAt: new Date(now - 21 * 60_000).toISOString(),
        },
      },
      now,
    ).priceUsd,
    null,
  );
  assert.equal(
    index.decodeClankerMarket({ market: null }, now).volume24hUsd,
    null,
  );
});

test("Public native lookup is GET-only, fixed-host, Base-only and exact-address bound", async () => {
  const original = globalThis.fetch,
    urls: URL[] | { searchParams: { get: (arg0: string) => unknown } }[] = [];
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url instanceof Request ? url.url : url);
    urls.push(parsed);
    assert.equal(parsed.origin, "https://www.clanker.world");
    assert.equal(parsed.searchParams.get("chainId"), "8453");
    assert.equal(init!.method, undefined);
    assert.equal(init!.credentials, "omit");
    assert.equal(init!.redirect, "error");
    const response = parsed.pathname.endsWith("/market")
      ? {
          market: {
            priceUsd: 0.02,
            marketCap: 2000,
            volume24h: 10,
            marketDataUpdatedAt: new Date().toISOString(),
          },
        }
      : {
          data: [
            parsed.searchParams.get("q")!.toLowerCase() === A.quote
              ? baseV4Row
              : baseV5Row,
          ],
          cursor: null,
        };
    return new Response(JSON.stringify(response), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await index.readClankerLaunchEnrichment(A.token);
    assert.equal(result!.token.toLowerCase(), A.token);
    assert.equal(result!.priceUsd, 0.02);
    assert.equal(result!.volume24hUsd, 10);
    assert.equal(urls.length, 2);
    assert.equal(
      stringValue(urls[0].searchParams.get("q")).toLowerCase(),
      A.token,
    );
    assert.equal(urls[0].searchParams.get("type"), "all");
    assert.equal(
      (await index.readClankerLaunchEnrichment(A.quote))!.version,
      "v4",
    );
    assert.equal(
      await index.readClankerLaunchEnrichment(A.other),
      null,
      "A wallet query cannot substitute a different token",
    );
    await assert.rejects(() => index.searchClankerAssets("x"), /two letters/);
    await assert.rejects(
      () => index.searchClankerAssets("ok", { limit: 21 }),
      /bounds/,
    );
    await assert.rejects(
      () => index.searchClankerAssets("0xmalformed"),
      /valid token/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("Clanker search and feeds retain upstream V4/V5 order across filtered and duplicate pages", async (context) => {
  const fetch = context.mock.method(
    globalThis,
    "fetch",
    async (url: string | URL) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("type"), "all");
      const pages = {
        first: {
          data: [{ ...baseV5Row, type: "clanker_v3" }],
          cursor: "second",
        },
        second: { data: [baseV4Row, baseV4Row], cursor: "third+/=" },
        "third+/=": { data: [baseV5Row], cursor: "last" },
        last: { data: [], partial: true },
      };
      return Response.json(
        fixtureValue(pages, searchParams.get("cursor") ?? "first"),
      );
    },
  );
  for (const options of [{ trending: true }, { recent: true }, {}]) {
    const first = await index.searchClankerAssets("token", {
      ...options,
      limit: 2,
    });
    assert.deepEqual(
      first.assets.map((asset) => asset.version),
      ["v4", "v5"],
    );
    assert.equal(first.nextCursor, "last");
    assert.equal(first.incomplete, false);
    const end = await index.searchClankerAssets("token", {
      ...options,
      limit: 2,
      cursor: first.nextCursor,
    });
    assert.deepEqual(end, { assets: [], nextCursor: null, incomplete: true });
  }
  const params = fetch.mock.calls.map(
    ({ arguments: [url] }) =>
      new URL(url instanceof Request ? url.url : url).searchParams,
  );
  assert.equal(params[0].get("sortBy"), "trending");
  assert.equal(params[0].get("includeMarket"), "true");
  assert.equal(params[2].get("cursor"), "third+/=");
  assert.equal(params[2].get("limit"), "1");
  assert.equal(params[4].get("sortBy"), "deployed-at");
  assert.equal(params[8].get("q"), "token");
});

test("Sparse catalog scans return continuation and reject cursor loops", async (context) => {
  const fetch = context.mock.method(
    globalThis,
    "fetch",
    async (url: string | URL) => {
      const cursor = new URL(url).searchParams.get("cursor");
      return Response.json({ data: [], cursor: String(Number(cursor) + 1) });
    },
  );
  assert.deepEqual(await index.searchClankerAssets("sparse"), {
    assets: [],
    nextCursor: "4",
    incomplete: true,
  });
  assert.equal(fetch.mock.calls.length, 4);
  fetch.mock.mockImplementation(async () =>
    Response.json({ data: [], cursor: "4" }),
  );
  await assert.rejects(
    index.searchClankerAssets("sparse", { cursor: "4" }),
    /pagination cursor/,
  );
});

test("An initial suffix-search retry uses a fresh random range; explicit salt and nonce remain fixed", async () => {
  const original = globalThis.fetch;
  const requests: {
    draft: { salt?: string; venueOptions: { miningStartNonce?: string } };
  }[] = [];
  globalThis.fetch = async (url, init) => {
    requests.push(JSON.parse(stringValue(init?.body)));
    return new Response('{"error":{"message":"captured"}}', { status: 400 });
  };
  try {
    const d = draft(),
      context: VenueContext = {
        manifest,
        account: A.account,
        provider: testDouble<import("ethers").AbstractProvider>({}),
      };
    await assert.rejects(
      () => venue.clankerVenue.prepareLaunch(context, d),
      /captured/,
    );
    await assert.rejects(
      () => venue.clankerVenue.prepareLaunch(context, d),
      /captured/,
    );
    assert.match(
      present(requests[0].draft.venueOptions.miningStartNonce),
      /^\d+$/,
    );
    assert.notEqual(
      requests[0].draft.venueOptions.miningStartNonce,
      requests[1].draft.venueOptions.miningStartNonce,
    );
    assert.equal(
      d.venueOptions.miningStartNonce,
      undefined,
      "User input must not be mutated",
    );
    await assert.rejects(
      () =>
        venue.clankerVenue.prepareLaunch(context, { ...d, salt: id("chosen") }),
      /captured/,
    );
    assert.equal(requests[2].draft.salt, id("chosen"));
    assert.equal(requests[2].draft.venueOptions.miningStartNonce, undefined);
    await assert.rejects(
      () =>
        venue.clankerVenue.prepareLaunch(context, {
          ...d,
          venueOptions: { ...d.venueOptions, miningStartNonce: "123" },
        }),
      /captured/,
    );
    assert.equal(requests[3].draft.venueOptions.miningStartNonce, "123");
  } finally {
    globalThis.fetch = original;
  }
});

test("automatic salt exhaustion gets three distinct ranges and fixed drafts get one attempt", async (t) => {
  const ranges: (string | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    ranges.push(
      JSON.parse(stringValue(init.body)).draft.venueOptions.miningStartNonce,
    );
    return Response.json(
      { error: { code: "SALT_SEARCH_EXHAUSTED", message: "exhausted" } },
      { status: 422 },
    );
  });
  const context: VenueContext = {
      manifest,
      account: A.account,
      provider: testDouble<import("ethers").AbstractProvider>({}),
    },
    d = draft();
  await assert.rejects(
    () => venue.clankerVenue.prepareLaunch(context, d),
    /exhausted/,
  );
  assert.equal(ranges.length, 3);
  assert.equal(new Set(ranges).size, 3);
  await assert.rejects(
    () =>
      venue.clankerVenue.prepareLaunch(context, { ...d, salt: id("fixed") }),
    /exhausted/,
  );
  await assert.rejects(
    () =>
      venue.clankerVenue.prepareLaunch(context, {
        ...d,
        venueOptions: { ...d.venueOptions, miningStartNonce: "4" },
      }),
    /exhausted/,
  );
  assert.deepEqual(ranges.slice(3), [undefined, "4"]);
});

function routeFixture(
  changes: {
    registered?: boolean | undefined;
    tokenFactory?: string | undefined;
    quote?: string | undefined;
    token?: string | undefined;
    initialized?: boolean | undefined;
    poolId?: string | undefined;
    spacing?: bigint | undefined;
    manager?: string | undefined;
    allowed?: boolean | undefined;
    sqrtPriceX96?: bigint | undefined;
    liquidity?: bigint | undefined;
  } = {},
) {
  const abi = AbiCoder.defaultAbiCoder(),
    key = {
      currency0: A.quote,
      currency1: A.token,
      fee: 0,
      tickSpacing: 60,
      hooks: A.hook,
    };
  const poolId = keccak256(
    abi.encode(
      ["address", "address", "uint24", "int24", "address"],
      Object.values(key),
    ),
  );
  const state = {
    registered: true,
    tokenFactory: A.native,
    quote: A.quote,
    token: A.token,
    initialized: true,
    poolId,
    decimals: 18,
    vault: ZeroAddress,
    vaultToken: A.token,
    vaultFactory: A.factory,
    funded: true,
    isVault: true,
    spacing: 60n,
    manager: A.manager,
    allowed: true,
    sqrtPriceX96: 1n << 96n,
    liquidity: 1000n,
    ...changes,
  };
  const abis = require("./src/fusion/live/venues/clanker-route-abis.json"),
    contracts = new Map();
  const add = (
    address: string,
    fragments: InterfaceAbi,
    values: {
      isVault?: () => boolean;
      vaultOf?: () => string;
      launchAdapter?: () => string;
      executor?: () => string;
      settlementToken?: () => string;
      token?: () => string;
      factory?: (() => string) | (() => string) | (() => string);
      funded?: () => boolean;
      nativeFactory?: () => string;
      nativeHook?: () => string;
      poolManager?: (() => string) | (() => string) | (() => string);
      manager?: () => string;
      validateRoute?: (args: string[]) => undefined;
      isLaunchToken?: () => boolean;
      hook?: () => string;
      tickSpacing?: () => bigint;
      creatorRights?: () => {
        originalCreator: string;
        currentCreator: string;
        pendingCreator: string;
        creatorFeeRecipient: string;
        poolId: string;
        metadataEditable: boolean;
      };
      decimals?: () => number;
      poolConfig?: () => (string | bigint | boolean | (string | bigint)[])[];
      extsload?: (args: unknown[][]) => string[];
    },
  ) =>
    contracts.set(address.toLowerCase(), {
      interface: new Interface(fragments),
      values,
    });
  add(
    A.factory,
    [
      "function isVault(address) view returns(bool)",
      "function vaultOf(address) view returns(address)",
      "function launchAdapter() view returns(address)",
      "function executor() view returns(address)",
      "function settlementToken() view returns(address)",
    ],
    {
      isVault: () => state.isVault,
      vaultOf: () => state.vault,
      launchAdapter: () => A.adapter,
      executor: () => A.executor,
      settlementToken: () => A.quote,
    },
  );
  add(
    A.vault,
    [
      "function token() view returns(address)",
      "function factory() view returns(address)",
      "function funded() view returns(bool)",
    ],
    {
      token: () => state.vaultToken,
      factory: () => state.vaultFactory,
      funded: () => state.funded,
    },
  );
  add(
    A.adapter,
    [
      "function nativeFactory() view returns(address)",
      "function nativeHook() view returns(address)",
      "function poolManager() view returns(address)",
    ],
    {
      nativeFactory: () => A.native,
      nativeHook: () => A.hook,
      poolManager: () => state.manager,
    },
  );
  add(
    A.executor,
    [
      "function manager() view returns(address)",
      "function validateRoute((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)[],address,address) view",
    ],
    {
      manager: () => A.manager,
      validateRoute: (args: string[]) => {
        assert.equal(args[1].toLowerCase(), A.quote);
        assert.equal(args[2].toLowerCase(), A.token);
        if (!state.allowed) throw new Error("unreviewed hook");
        return undefined;
      },
    },
  );
  add(A.native, abis.factory, {
    isLaunchToken: () => state.registered,
    hook: () => A.hook,
    poolManager: () => A.manager,
    tickSpacing: () => state.spacing,
    creatorRights: () => ({
      originalCreator: A.account,
      currentCreator: A.account,
      pendingCreator: ZeroAddress,
      creatorFeeRecipient: A.account,
      poolId: state.poolId,
      metadataEditable: false,
    }),
  });
  add(
    A.token,
    [
      "function decimals() view returns(uint8)",
      "function factory() view returns(address)",
    ],
    { decimals: () => state.decimals, factory: () => state.tokenFactory },
  );
  add(A.hook, abis.hook, {
    factory: () => A.native,
    poolManager: () => A.manager,
    poolConfig: () => [
      state.initialized,
      false,
      state.token,
      state.quote,
      A.account,
      A.account,
      [10_000_000n, 500_000n, 1_000_000n, A.other],
      [99_000_000n, 20n],
      1n,
      false,
      ZeroAddress,
      ZeroAddress,
      [2_000_000n, 3_000_000n, 100_000_000n, 0n, 0n, 0n, 0n],
    ],
  });
  add(
    A.manager,
    ["function extsload(bytes32[] slots) view returns(bytes32[] values)"],
    {
      extsload: (args: unknown[][]) => {
        const slot = keccak256(
          abi.encode(["bytes32", "uint256"], [poolId, 6n]),
        );
        assert.equal(args[0][0], slot);
        assert.equal(args[0][1], toBeHex(BigInt(slot) + 3n, 32));
        return [toBeHex(state.sqrtPriceX96, 32), toBeHex(state.liquidity, 32)];
      },
    },
  );
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async () => ({
      number: 42,
      hash: id("block"),
      timestamp: 1_800_000_000,
    }),
    getCode: async () => "0x01",
    call: async (tx: { blockTag: unknown; to: string }) => {
      assert.equal(tx.blockTag, 42);
      const c = contracts.get(tx.to.toLowerCase());
      assert(c);
      const decoded = c.interface.parseTransaction(tx),
        result = c.values[decoded.name](decoded.args);
      return c.interface.encodeFunctionResult(
        decoded.fragment,
        decoded.fragment.outputs.length === 0
          ? []
          : decoded.fragment.outputs.length > 1
            ? result
            : [result],
      );
    },
  };
  return { provider, key, state };
}

test("Catalog route comes from native registration and the actual active PoolManager pool", async () => {
  const f = routeFixture(),
    route = await venue.resolveClankerAssetRoute(
      testDouble<import("ethers").AbstractProvider>(f.provider),
      manifest,
      A.token,
    );
  assert.deepEqual(
    route?.map(
      (p: { currency0: string; currency1: string; hooks: string }) => ({
        ...p,
        currency0: p.currency0.toLowerCase(),
        currency1: p.currency1.toLowerCase(),
        hooks: p.hooks.toLowerCase(),
      }),
    ),
    [f.key],
  );
  assert.deepEqual(
    await venue.resolveClankerAssetRoute(
      testDouble<import("ethers").AbstractProvider>(f.provider),
      manifest,
      A.quote,
    ),
    [],
  );
  for (const change of [
    { registered: false },
    { tokenFactory: A.other },
    { quote: A.other },
    { token: A.other },
    { initialized: false },
    { poolId: ZeroHash },
    { spacing: 120n },
    { manager: A.other },
    { allowed: false },
    { sqrtPriceX96: 0n },
    { liquidity: 0n },
  ]) {
    const bad = routeFixture(change);
    assert.equal(
      await venue.resolveClankerAssetRoute(
        testDouble<import("ethers").AbstractProvider>(bad.provider),
        manifest,
        A.token,
      ),
      null,
      JSON.stringify(change, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    );
  }
});

test("Constituent provenance survives route failure and rejects inconsistent registry claims", async () => {
  const { assessClankerConstituent } = bundled("clanker-eligibility");
  const assess = async (changes: {} | undefined, route?: never[]) => {
    const { provider } = routeFixture(changes);
    return assessClankerConstituent(
      testDouble<import("ethers").AbstractProvider>(provider),
      manifest,
      A.token,
      await provider.getBlock(),
      route,
    );
  };
  const inKind = await assess({ decimals: 6, liquidity: 0n });
  assert.equal(inKind.decimals, 6);
  assert.equal(inKind.source, "clanker-v5");
  assert.equal(inKind.route, null);
  assert.match(present(inKind.routeReason), /active liquidity/);
  assert.match(
    present((await assess({}, [])).routeReason),
    /No settlement swap route/,
  );
  await assert.rejects(
    () => assess({ registered: false }, []),
    /Neither a registered Fusion token nor a Clanker V5 launch/,
  );
  await assert.rejects(
    () => assess({ decimals: 19 }, []),
    /Unsupported token decimals/,
  );
  const fusion = await assess({ registered: false, vault: A.vault }, []);
  assert.equal(fusion.source, "fusion");
  assert.equal(fusion.vault!.toLowerCase(), A.vault);
  for (const invalid of [
    { vaultToken: A.other },
    { vaultFactory: A.other },
    { isVault: false },
    { funded: false },
  ]) {
    await assert.rejects(
      () => assess({ vault: A.vault, ...invalid }, []),
      /Invalid Fusion token-to-vault registration/,
    );
  }
});

test("Typed basket requests bind protocol paths and reject legacy deployments or malformed routes", () => {
  const d = draft();
  d.mode = "withQuote";
  d.maxQuote = d.quoteBudget + 100n;
  d.basket = {
    assets: [A.token],
    amounts: [10n],
    routes: [[]],
    executionRoutes: [
      {
        kind: "v3" as const,
        tokens: [A.quote, A.other, A.token],
        fees: [500, 10000],
      },
    ],
  };
  const m: DeploymentManifest = { ...manifest, executionVersion: 2 };
  const request = body(d),
    parsed = protocol.parseClankerPrepareRequest(request, m);
  assert.deepEqual(
    arrayValue(recordValue(parsed.config.basket).executionRoutes)[0],
    {
      protocol: 1,
      v4: [],
      tokens: [A.quote, A.other, A.token].map(getAddress),
      fees: [500, 10000],
    },
  );
  assert.throws(
    () => protocol.parseClankerPrepareRequest(request, manifest),
    /version 2/,
  );
  const changed = structuredClone(request);
  changed.draft.basket.executionRoutes[0].fees[0] = 3000;
  assert.notEqual(
    protocol.parseClankerPrepareRequest(changed, m).requestHash,
    parsed.requestHash,
  );
  for (const mutate of [
    (r: { tokens: string[] }) => r.tokens.pop(),
    (r: { tokens: string[] }) => r.tokens.push(A.factory),
    (r: { tokens: string[] }) => (r.tokens[1] = r.tokens[0]),
    (r: { fees: number[] }) => (r.fees[0] = 1.5),
    (r: { kind: string }) => (r.kind = "universal"),
    (r: { router: string }) => (r.router = A.other),
  ]) {
    const invalid = structuredClone(request);
    mutate(invalid.draft.basket.executionRoutes[0]);
    assert.throws(
      () => protocol.parseClankerPrepareRequest(invalid, m),
      protocol.ClankerInputError,
    );
  }
});
