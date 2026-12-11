import { present } from "../lib/values.cts";
("use strict");
import { ethers } from "ethers";
import type { Venue } from "../../frontend/src/fusion/live/types";
const BASE = Object.freeze({
  poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
  v3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
  v3Router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  weth: "0x4200000000000000000000000000000000000006",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  clanker: {
    factory: "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0",
    hook: "0x5E320eA6278107968C119942E57d876c5F922AcC",
    buyAdapter: "0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544",
    feeEscrow: "0x5dd237d1f716C65426CCd2FAe82B95109825FA61",
  },
  bankr: {
    factory: "0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E",
    hook: "0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc",
    ledger: "0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7",
    settings: "0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa",
    registry: "0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80",
  },
});
const same = (a: unknown, b: unknown) =>
  String(a).toLowerCase() === String(b).toLowerCase();
const reviewedHooks = () => [BASE.clanker.hook, BASE.bankr.hook];
function hooksFor(additional: string[] = []) {
  if (!Array.isArray(additional))
    throw new Error("additionalAllowedHooks must be an array.");
  return [
    ...new Map(
      [...reviewedHooks(), ...additional.map(ethers.getAddress)].map((x) => [
        x.toLowerCase(),
        x,
      ]),
    ).values(),
  ];
}
function routerOptions(
  config: { deployUsdtRouter?: boolean; deployQuickBuyRouter?: boolean },
  quote: string,
) {
  for (const name of ["deployUsdtRouter", "deployQuickBuyRouter"] as const) {
    if (config[name] !== undefined && typeof config[name] !== "boolean")
      throw new Error(`${name} must be boolean.`);
  }
  const usdc = same(quote, BASE.usdc);
  const usdt = config.deployUsdtRouter ?? usdc;
  const quickBuy = config.deployQuickBuyRouter ?? usdc;
  if (!usdc && (usdt || quickBuy))
    throw new Error(
      "USDT and Quick Buy wrappers require Base USDC settlement. Explicitly disable both for another standalone quote.",
    );
  return { usdt, quickBuy };
}
function definitionsFor(
  venue: Venue,
  contracts: Record<string, string>,
  native: Record<string, string>,
  quote: string,
  cap: bigint,
  referenceFee: number,
  hooks: string[],
  launchpadId: bigint | undefined,
  routers: { usdt: boolean; quickBuy: boolean },
  executionVersion?: number,
) {
  if (executionVersion !== undefined && executionVersion !== 2)
    throw new Error("Unsupported executionVersion.");
  if (venue !== "clanker")
    throw new Error("UNSUPPORTED_LAUNCH_VENUE: Native Fusion launches support Clanker only.");
  const prefix = "FusionClanker";
  const rows: [string, string, unknown[]][] = [
    ["inventory", "FusionInventory", [BASE.poolManager]],
    executionVersion === 2
      ? [
          "executor",
          "FusionExecutor",
          [BASE.poolManager, hooks, BASE.v3Factory, BASE.v3Router, BASE.weth],
        ]
      : ["executor", "V4Executor", [BASE.poolManager, hooks]],
    ["guard", "V3TwapGuard", [BASE.v3Factory, referenceFee]],
    [
      "adapter",
      prefix + "Adapter",
      [native.factory, native.buyAdapter],
    ],
    [
      "implementation",
      "FusionVault",
      [
        quote,
        cap,
        contracts.adapter,
        contracts.executor,
        contracts.guard,
        contracts.inventory,
      ],
    ],
    ["factory", prefix + "Factory", [contracts.implementation]],
  ];
  if (routers.usdt)
    rows.push(["usdtRouter", "FusionUsdtRouter", [contracts.factory]]);
  if (routers.quickBuy)
    rows.push(["quickBuyRouter", "FusionQuickBuyRouter", []]);
  return rows;
}

// Only canonical getters are read, all at one block. This is infrastructure
// eligibility, never a substitute for resolving and simulating the actual launch.
async function readNativePolicy(
  provider: ethers.JsonRpcProvider,
  venue: Venue,
  quote: string,
  cap: bigint,
  id: bigint | undefined,
  decimals: number,
  blockTag: number,
) {
  const at = { blockTag };
  const verify = (label: string, actual: unknown, expected: unknown) => {
    if (!same(actual, expected))
      throw new Error(
        `Native ${label} wiring differs from the reviewed suite.`,
      );
  };
  if (venue === "clanker") {
    const n = BASE.clanker;
    const f = new ethers.Contract(
      n.factory,
      [
        "function hook() view returns(address)",
        "function poolManager() view returns(address)",
        "function launchBuyAdapter() view returns(address)",
        "function launchSupply() view returns(uint256)",
        "function launchCreationEnabled() view returns(bool)",
        "function configVersion() view returns(uint64)",
        "function quoteRevision(address) view returns(uint64)",
        "function nativeLaunchFee() view returns(uint256)",
        "function quoteConfig(address) view returns(bool registered,uint8 quoteDecimals,int24 startTick)",
      ],
      provider,
    );
    const [
      hook,
      manager,
      buy,
      supply,
      enabled,
      version,
      revision,
      fee,
      config,
    ] = await Promise.all([
      f.hook(at),
      f.poolManager(at),
      f.launchBuyAdapter(at),
      f.launchSupply(at),
      f.launchCreationEnabled(at),
      f.configVersion(at),
      f.quoteRevision(quote, at),
      f.nativeLaunchFee(at),
      f.quoteConfig(quote, at),
    ]);
    verify("hook", hook, n.hook);
    verify("PoolManager", manager, BASE.poolManager);
    verify("launch-buy adapter", buy, n.buyAdapter);
    for (const [address, checks] of [
      [
        n.hook,
        {
          factory: n.factory,
          poolManager: BASE.poolManager,
          feeEscrow: n.feeEscrow,
          launchBuyAdapter: n.buyAdapter,
        },
      ],
      [n.feeEscrow, { hook: n.hook, poolManager: BASE.poolManager }],
      [
        n.buyAdapter,
        {
          factory: n.factory,
          launchHook: n.hook,
          poolManager: BASE.poolManager,
        },
      ],
    ] as [string, Record<string, string>][]) {
      for (const [getter, expected] of Object.entries(checks)) {
        const contract = new ethers.Contract(
          address,
          [`function ${getter}() view returns(address)`],
          provider,
        );
        verify(getter, await contract[getter](at), expected);
      }
    }
    const blockers = [];
    if (!enabled)
      blockers.push({
        code: "LAUNCH_DISABLED",
        message: "Clanker creation is disabled.",
      });
    if (supply !== cap)
      blockers.push({
        code: "SUPPLY_MISMATCH",
        message: "The configured supply must equal Clanker launchSupply.",
      });
    if (!config.registered || config.quoteDecimals !== BigInt(decimals))
      blockers.push({
        code: "QUOTE_DISABLED",
        message:
          "The native quote must be registered with the actual token precision.",
      });
    return {
      blockers,
      warnings: [],
      configVersion: version,
      quoteRevision: revision,
      nativeLaunchFee: fee,
      startTick: config.startTick,
    };
  }
  throw new Error("UNSUPPORTED_LAUNCH_VENUE: Native Fusion launches support Clanker only.");
}

export {
  BASE,
  reviewedHooks,
  hooksFor,
  routerOptions,
  definitionsFor,
  readNativePolicy,
};
