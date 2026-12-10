import { toBeHex } from "ethers";
import type { Address } from "../../frontend/src/fusion/live/types";
export function addressBook<const Names extends readonly string[]>(
  names: Names,
): Record<Names[number], Address> {
  return Object.fromEntries(
    names.map((name, index) => [name, toBeHex(index + 1, 20)]),
  ) as Record<Names[number], Address>;
}
export function pick<T extends object, const Keys extends readonly (keyof T)[]>(
  value: T,
  keys: Keys,
): Pick<T, Keys[number]> {
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<
    T,
    Keys[number]
  >;
}
/** Read a dynamic mock ABI method name; missing methods remain undefined. */
export function fixtureValue<T extends object>(
  values: T,
  name: string,
): T[keyof T] | undefined {
  return values[name as keyof T];
}

import type { LiveMarket } from "../../frontend/src/fusion/live/types";
/** Complete neutral market for tests; each case supplies the behavior it exercises. */
export function marketFixture(overrides: Partial<LiveMarket> = {}): LiveMarket {
  const zero = "0x0000000000000000000000000000000000000000";
  return {
    venue: "clanker",
    vault: zero,
    creator: zero,
    launchBlock: 0,
    token: { address: zero, name: "Fixture", symbol: "TEST", decimals: 18 },
    assets: [],
    collateral: [],
    routes: {},
    pool: {
      currency0: zero,
      currency1: zero,
      fee: 3000,
      tickSpacing: 60,
      hooks: zero,
    },
    maxSupply: 0n,
    outstanding: 0n,
    inventory: 0n,
    creatorCredit: 0n,
    accumulationCash: 0n,
    retirementCash: 0n,
    pending: { creator: 0n, accumulation: 0n, retirement: 0n },
    unclaimedRevenue: 0n,
    revenue: {
      denominator: 10000,
      accumulation: 0,
      retirement: 0,
      minStrategyQuote: 0n,
    },
    lastAccumulation: 0,
    lastRetirement: 0,
    buyFeeBps: 0,
    closed: false,
    warnings: [],
    ...overrides,
  };
}

import type { DeploymentManifest } from "../../frontend/src/fusion/live/types";
export function deploymentFixture(
  overrides: Partial<DeploymentManifest> = {},
): DeploymentManifest {
  const contracts = addressBook([
    "factory",
    "implementation",
    "adapter",
    "executor",
    "guard",
    "inventory",
  ]);
  return {
    venue: "clanker",
    chainId: 31337,
    maxSupply: "1000000000000000000000",
    settlementToken: toBeHex(100, 20) as Address,
    contracts,
    native: {},
    ...overrides,
  };
}
