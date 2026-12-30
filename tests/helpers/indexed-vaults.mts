import assert from "node:assert/strict";
import { some } from "@fusion/catalog-contracts";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { projectDeposits } from "../../backend/src/indexing/baskets.js";
import type { Registry } from "../../backend/src/indexing/registry.js";
import type { Spot } from "../../backend/src/indexing/holdings.js";
import { integer, scale } from "../../backend/src/assets/spotBacking.js";
import { basePin } from "./backend-settings.mts";
import type { vaultFixture } from "../unit/catalog/fixtures/vault.mts";

/** Indexed holdings at the fixture head, including a nested child and the earlier V5 factory. */
export function indexedVaults(
  fixture: ReturnType<typeof vaultFixture>,
  block: { number: number; hash: string; timestamp: number },
) {
  const { manifest, state, child, parent, oldShare, oldFactory, stock } = fixture;
  const runtime = publicRuntime(basePin, manifest);
  assert.equal(runtime.kind, "ok");
  const factory = manifest.contracts.factory.toLowerCase();
  const settlement = manifest.settlementToken.toLowerCase();
  const fork = {
    profile: "dev",
    chainId: 31337,
    scopeId: "fixture",
    generationId: "g1",
    runtimeGeneration: runtime.value.generation,
    pinNumber: basePin.blockNumber,
    pinHash: basePin.blockHash,
    instanceId: state.instance,
    deploymentHash: block.hash,
    factory,
    executor: manifest.contracts.executor,
    headHash: block.hash,
  } as const;
  const registry: Registry = { deposits: [], native: [] };
  const markets = new Map<string, Spot>();
  const shares = 10n ** 18n;
  const one = 1n << 192n;
  for (const [vault, owner, symbol] of [
    [child, factory, "LEAF"],
    [parent, factory, "MIX"],
    [oldShare, oldFactory, "FIVE"],
  ]) {
    const index = registry.deposits.length;
    registry.deposits.push({
      id: "launch-" + index,
      createdAtMs: some(block.timestamp * 1000),
      blockNumber: block.number,
      transactionIndex: index,
      logIndex: 2 * index + 1,
      value: {
        name: some("Portfolio"),
        symbol: some(symbol),
        vault,
        token: vault,
        creator: state.funder,
        factory: owner,
        seedEventId: "seed-" + index,
        initialShares: shares,
        initialSpend: 1_000_000n,
        isolated: true,
      },
    });
    const nested = vault === parent;
    const cash = nested ? 500_000n : 1_000_000n;
    const positions: Spot["positions"] = nested
      ? [
          { kind: "token", address: stock, quantity: 3_000_000n, value: scale({ n: one, d: one }, 3_000_000n, 1n) },
          { kind: "child", address: child, quantity: shares },
        ]
      : [{ kind: "token", address: settlement, quantity: 7_000_000n, value: integer(7_000_000n) }];
    positions.push({ kind: "cash", address: settlement, quantity: cash, value: integer(cash) });
    markets.set(vault, {
      address: vault,
      name: "Portfolio",
      metadata: null,
      supply: 2n * shares,
      depth: nested ? 1 : 0,
      legs: nested ? 2 : 1,
      positions,
      holders: null,
      observed: true,
    });
  }
  return { collection: projectDeposits({ fork }, block, registry, markets), runtime: runtime.value };
}
