import type { ExecutionRoute } from "./types";
import { decodeExecutionRoute, parseExecutionRoute } from "./executionRoutes";
import { hashValue } from "./units";
import { Contract, Interface, type TransactionReceipt } from "ethers";
import { ERC20_ABI, FACTORY_ABI, VAULT_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import { sameAddress } from "./units";
import { poolIdOf } from "./valuation";

const factoryAbi = new Interface(FACTORY_ABI);
const predictorAbi = ["function predictToken(address,address,(string,string,string,bytes32,uint256,uint256,uint256,uint256,uint256,bytes)) view returns(address)"];

interface Expectations {
  vault: string;
  token: string;
  assets: readonly string[];
  amounts: readonly bigint[];
  executionRoutes?: readonly ExecutionRoute[];
  seedShares: bigint;
  maxSupply: bigint;
  minCreatorShares: bigint;
}

export async function checkLaunchReceipt(backend: LiveBackend, receipt: TransactionReceipt, account: string, expected: Expectations) {
  const { provider, manifest } = backend;
  const factory = manifest.contracts.factory;
  const at = { blockTag: receipt.blockNumber };
  const events = receipt.logs.filter(log => sameAddress(log.address, factory)
    && log.topics[0] === factoryAbi.getEvent("PortfolioLaunched")!.topicHash);
  const event = events.length === 1 && factoryAbi.parseLog(events[0])?.args;
  if (receipt.status !== 1 || !receipt.to || !sameAddress(receipt.to, factory) || !sameAddress(receipt.from, account)
    || !event || !sameAddress(event.creator, account) || !sameAddress(event.vault, expected.vault)
    || !sameAddress(event.token, expected.token) || event.outstandingSupply !== expected.seedShares)
    throw new Error("Launch receipt identity verification failed.");

  const registry = new Contract(factory, FACTORY_ABI, provider);
  const vault = new Contract(expected.vault, VAULT_ABI, provider);
  const share = new Contract(expected.token, ERC20_ABI, provider);
  const [registered, registeredVault, token, assets, outstanding, inventory, creatorHeld, pool, collateral] = await Promise.all([
    registry.isVault(expected.vault, at), registry.vaultOf(expected.token, at), vault.token(at), vault.constituents(at),
    vault.outstandingSupply(at), vault.inventory(at), share.balanceOf(account, at), vault.pool(at),
    Promise.all(expected.assets.map(asset => vault.collateralBalance(asset, at))),
  ]);
  if (!registered || !sameAddress(registeredVault, expected.vault) || !sameAddress(token, expected.token)
    || event.poolId !== poolIdOf({ currency0: pool.currency0, currency1: pool.currency1, hooks: pool.hooks,
      fee: Number(pool.fee), tickSpacing: Number(pool.tickSpacing) })
    || ![pool.currency0, pool.currency1].some(a => sameAddress(a, token))
    || ![pool.currency0, pool.currency1].some(a => sameAddress(a, manifest.settlementToken))
    || outstanding !== expected.seedShares || inventory !== expected.maxSupply - outstanding
    || event.creatorShares !== creatorHeld || creatorHeld < expected.minCreatorShares
    || assets.length !== expected.assets.length || expected.assets.some((asset, i) =>
      !sameAddress(asset, assets[i]) || expected.amounts[i] !== collateral[i]))
    throw new Error(`Launch mined (${receipt.hash}). Receipt-block verification failed. Inspect the vault before retrying.`);

  if (expected.executionRoutes) {
    const stored = await Promise.all(expected.assets.map(async asset => decodeExecutionRoute(await vault.executionRoute(asset, at))));
    if (hashValue(stored) !== hashValue(expected.executionRoutes.map(parseExecutionRoute))) throw new Error("Stored execution routes differ from the launch commitment.");
  }

  // Historical calls use a block number. Discard their results if the block was replaced.
  if ((await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash)
    throw new Error("Launch receipt block changed.");
}

export async function recoverLaunchReceipt(backend: LiveBackend, receipt: TransactionReceipt, account: string) {
  const { provider, manifest } = backend;
  const tx = await provider.getTransaction(receipt.hash);
  if (manifest.venue !== "clanker" || manifest.chainId !== 31337 || !tx || tx.chainId !== BigInt(manifest.chainId)
    || tx.hash !== receipt.hash || tx.blockNumber !== receipt.blockNumber || tx.blockHash !== receipt.blockHash
    || !tx.to || !sameAddress(tx.to, manifest.contracts.factory) || !sameAddress(tx.from, account))
    throw new Error("Mined launch transaction is unavailable for this deployment.");
  const call = factoryAbi.parseTransaction({ data: tx.data });
  if (!call || !["createVaultInKind", "createVaultWithQuote", "createVaultWithRoutes"].includes(call.name))
    throw new Error("Transaction is not a factory launch.");
  const [basket, config] = call.args;
  const at = { blockTag: receipt.blockNumber };
  const registry = new Contract(manifest.contracts.factory, FACTORY_ABI, provider);
  const adapter = new Contract(manifest.contracts.adapter, predictorAbi, provider);
  const vault = await registry.predictVault(account, config.salt, at);
  // Forward the mined configuration only to the adapter's read-only token predictor.
  const token = await adapter.predictToken(vault, manifest.settlementToken, config.toArray(), at);
  await checkLaunchReceipt(backend, receipt, account, { vault, token, assets: basket.assets, amounts: basket.amounts,
    ...(call.name === "createVaultWithRoutes" && { executionRoutes: Array.from(basket.routes, route => decodeExecutionRoute(route as Parameters<typeof decodeExecutionRoute>[0])) }),
    seedShares: config.seedShares, maxSupply: config.maxSupply, minCreatorShares: config.minCreatorShares });
}
