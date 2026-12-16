import assert from "node:assert/strict";
import { AbiCoder, Contract, ZeroAddress, id, keccak256, type AbstractProvider } from "ethers";
import { z } from "zod";
import { encodeExecutionRoute } from "../../packages/fusion-read/src/executionRoutes";
import { ALLOCATOR_ABI, INDEX_ERC20_ABI, ROUTE_TUPLE, STRATEGY_FACTORY_ABI, STRATEGY_ROUTES,
  STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi";
import type { StrategyDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { asAddress } from "../../packages/fusion-read/src/readAddress";
import type { Address, BlockRef } from "../../packages/fusion-read/src/types";
import { vaultMarketRatio } from "../../packages/fusion-read/src/vaultRoutes";
import { fork } from "./base-fork.cts";
import { strategyAddresses } from "./strategy-fork.cts";
import { ax1, stockRegistry } from "./vault-base-markets.cts";

export const usdc = asAddress(strategyAddresses.usdc);
export const cap = 5_000_000n;
export const stock = asAddress("0xb200000000000000000000C2e324d24d7eEcd1fb"); // AAPLc
export const underlying = asAddress("0xb20000000000000000000078ee7ce2fE4908108C"); // NVDAc
// This native V5 pool passes the indexed executor's active-liquidity and provenance checks at the pin.
export const clanker = asAddress(ax1);
const pool = { currency0: clanker, currency1: usdc, hooks: asAddress(fork.native.hook), fee: 0, tickSpacing: 200 };
export const marketRoute = encodeExecutionRoute({ kind: "v4", pools: [pool] });
export const marketDigest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [marketRoute]));
// Basket, creator, Avantis, then two reserved legacy V6 slots that must stay zero.
export const weights = [4000, 1000, 5000, 0, 0] as const;
const fees = { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: weights[0] };
export const leafSalt = id("fusion:v6-browser:leaf");
const avantisThreshold = 1_000_000n;

/** The legacy V6 route tuple returned by routeConfig(). Only Avantis is configured; reserved slots stay zero. */
export function strategyRoutes(operator: string, guardian: string) {
  return [operator, guardian, strategyAddresses.avUSDC, [ZeroAddress, ZeroAddress, ZeroAddress],
    [avantisThreshold, 0n, 0n], [cap, 0n, 0n], [0n, 0n]] as const;
}

/** FusionStrategyFactory constructor arguments after the quote, executor and protocol recipient. */
export function strategyFactoryArgs(routes: ReturnType<typeof strategyRoutes>) {
  const [operator, guardian, avUSDC, , thresholds, maxAmounts] = routes;
  return [operator, guardian, avUSDC, thresholds[0], maxAmounts[0]] as const;
}

export function routeHash(routes: readonly unknown[]): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [usdc, routes]));
}

export async function head(provider: AbstractProvider) {
  const block = await provider.getBlock("latest");
  assert(block?.hash && block.gasLimit > 0n, "Missing local head");
  return { number: block.number, hash: block.hash, timestamp: block.timestamp, gasLimit: block.gasLimit };
}

// Spot values only size the fixture. Both directions must also settle in the funded preview.
async function amount(provider: AbstractProvider, block: BlockRef, asset: Address, budget: bigint) {
  assert.notEqual(await provider.getCode(asset, block.number), "0x", "Missing market token");
  const token = new Contract(asset, INDEX_ERC20_ABI, provider);
  assert.equal(await token.decimals({ blockTag: block.number }), asset === clanker ? 18n : 8n);
  const entry = stockRegistry.pools.find(row => row.address === asset);
  const route = asset === clanker ? { kind: "v4" as const, pools: [pool] }
    : { kind: "aerodrome" as const, pool: asAddress(z.string().parse(entry?.pool)) };
  const price = await vaultMarketRatio(provider, usdc, asset, route, block);
  assert(price && price.denominator > 0n, "Missing active market liquidity");
  const raw = budget * price.numerator / price.denominator;
  assert(raw >= 2n, "Market size rounds to zero on exit");
  return raw;
}

export async function leafCreation(provider: AbstractProvider) {
  const block = await head(provider);
  const raw = await amount(provider, block, underlying, 3_000_000n);
  return {
    name: "Fusion NVDAc Leaf", symbol: "V6LEAF", metadataURI: "", salt: leafSalt,
    assets: [underlying], amounts: [raw], maxQuote: cap, deadline: block.timestamp + 600, fees,
  };
}

export async function checkPreview(provider: AbstractProvider, deployment: StrategyDeployment,
  funder: string, expectedCode: string) {
  const { preview, contracts, routeConfigHash } = deployment;
  const code = await provider.getCode(preview);
  assert(code !== "0x" && code === expectedCode, "Unexpected V6 preview bytecode");
  const reader = new Contract(preview, [
    "function factory() view returns(address)", "function funder() view returns(address)",
    "function executionVersion() view returns(uint256)", "function routeConfigHash() view returns(bytes32)",
  ], provider);
  assert.equal(await reader.executionVersion(), 6n);
  assert.equal(await reader.factory(), contracts.factory);
  assert.equal(await reader.routeConfigHash(), routeConfigHash);
  assert.equal(await reader.funder(), funder);
  const quote = new Contract(usdc, INDEX_ERC20_ABI, provider);
  assert(await quote.balanceOf(funder) >= 2n * cap);
  assert.equal(await quote.allowance(funder, preview), 2n * cap);
}

export async function checkLeaf(provider: AbstractProvider, deployment: StrategyDeployment,
  address: Address, creator: string) {
  const { contracts, deploymentBlock, routeConfigHash } = deployment;
  const factory = new Contract(contracts.factory, STRATEGY_FACTORY_ABI, provider);
  const leaf = new Contract(address, STRATEGY_VAULT_ABI, provider);
  assert.equal(await factory.predictVault(creator, leafSalt), address);
  assert.equal(await factory.isVault(address), true);
  assert.equal(await factory.vaultOf(address), address);
  const events = await factory.queryFilter(factory.filters.PortfolioCreated(creator, address, address), deploymentBlock);
  assert.equal(events.length, 1, "Missing unique leaf discovery event");
  assert.equal(await leaf.creator(), creator);
  assert.equal(await leaf.factory(), contracts.factory);
  assert.equal(await leaf.funded(), true);
  assert.equal(await leaf.closed(), false);
  assert.equal(await leaf.nestingDepth(), 0n);
  assert.deepEqual(Array.from(await leaf.constituents()), [underlying]);
  const supply = await leaf.totalSupply();
  const holding = await leaf.collateralBalance(underlying);
  assert(supply > 0n && holding > 0n && await leaf.cashBalance() > 0n);
  assert.equal(await new Contract(underlying, INDEX_ERC20_ABI, provider).balanceOf(address), holding);
  const allocator = new Contract(await leaf.allocator(), ALLOCATOR_ABI, provider);
  assert.equal(await allocator.vault(), address);
  assert.equal(await allocator.settlement(), usdc);
  assert.equal(await allocator.routeConfigHash(), routeConfigHash);
  for (const [i, weight] of weights.entries()) assert.equal(await allocator.weights(i), BigInt(weight));
}

const positive = z.bigint().positive();
const simulation = z.tuple([z.string(), z.string(), positive, positive, positive, positive]);
const measurement = z.tuple([positive, positive, positive]);

export async function simulateCreation(provider: AbstractProvider, preview: Contract, factory: Contract,
  creation: string) {
  const block = await head(provider);
  const at = { from: ZeroAddress, blockTag: block.number };
  const [target, hash, spent, shares, deposited, received] = simulation.parse(
    await preview.simulate.staticCall(creation, at));
  assert.equal(target, await factory.getAddress());
  assert.equal(hash, keccak256(creation));
  assert(spent * 10_100n <= cap * 10_000n && deposited <= cap, "Insufficient quote protection");
  assert.equal(shares, (spent - (spent * 2n + 99n) / 100n) * 10n ** 12n);
  const [creationGas, buyGas, sellGas] = measurement.parse(await preview.measure.staticCall(creation, at));
  const previewGas = await preview.simulate.estimateGas(creation, { from: ZeroAddress, gasPrice: 0n });
  for (const cost of [creationGas, buyGas, sellGas, previewGas]) assert(cost <= block.gasLimit);
  assert.equal((await head(provider)).hash, block.hash, "Head changed during preview");
  return { hash, spent, shares, deposited, received, creationGas, buyGas, sellGas, previewGas, blockGasLimit: block.gasLimit };
}

export async function mixedPreview(provider: AbstractProvider, deployment: StrategyDeployment, leaf: Address,
  preview: Contract) {
  const factory = new Contract(deployment.contracts.factory, STRATEGY_FACTORY_ABI, provider);
  const vault = new Contract(leaf, STRATEGY_VAULT_ABI, provider);
  const block = await head(provider);
  const balances = async () => [await vault.totalSupply(), await vault.cashBalance(), await vault.collateralBalance(underlying)];
  const before = await balances();
  const salt = id("fusion:v6-browser:discarded-parent");
  const predicted = await factory.predictVault(deployment.preview, salt);
  const creation = factory.interface.encodeFunctionData("createPortfolio", [{
    name: "Mixed preview", symbol: "MIX", metadataURI: "", salt, assets: [stock, clanker, leaf],
    amounts: [await amount(provider, block, stock, 1_000_000n), await amount(provider, block, clanker, 1_000_000n),
      before[0] / 3n], maxQuote: cap, deadline: block.timestamp + 600, fees,
  }, weights]);
  const result = await simulateCreation(provider, preview, factory, creation);
  assert.equal(await factory.isVault(predicted), false);
  assert.equal(await provider.getCode(predicted), "0x");
  assert.deepEqual(await balances(), before);
  assert.equal((await head(provider)).hash, block.hash);
  return result;
}
