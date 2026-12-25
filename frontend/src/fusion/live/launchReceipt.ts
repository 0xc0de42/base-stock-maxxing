import { SUPPORTED_CHAIN_IDS } from "../../config/constants";
import { logger } from "../../config/logger";
import type { Address, BlockRef, ExecutionRoute, UnsignedCall } from "./types";
export { checkIndexLaunchReceipt } from "./indexReceipt";
import { decodeExecutionRoute, parseExecutionRoute } from "./executionRoutes";
import { Contract, Interface, encodeBytes32String, type TransactionReceipt, type TransactionResponse } from "ethers";
import { FACTORY_ABI, VAULT_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import { asAddress, hashValue, sameAddress } from "./units";
import { poolIdOf } from "./valuation";

export interface LaunchEvidence {
  share: Address;
  vault: Address;
  factory: Address;
  account: Address;
  chainId: number;
  issuanceModel: "inventory" | "deposit";
  hash: string;
  block: BlockRef;
  clankerToken?: Address;
  poolId?: string;
}
export type LaunchEvent = { state: "verified" | "reorged"; evidence: LaunchEvidence };
const listeners = new Set<(event: LaunchEvent) => void>();
export function subscribeLaunchEvidence(listener: (event: LaunchEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function publishLaunchEvidence(event: LaunchEvent): void {
  for (const listener of listeners) {
    try {
      listener(structuredClone(event));
    } catch (error) {
      logger.error("launch.subscriber.failed", { error });
    }
  }
}

type NativeReader = Pick<LiveBackend, "manifest" | "provider">;
const factoryAbi = new Interface(FACTORY_ABI);

interface Expectations {
  vault: string;
  token: string;
  assets: readonly string[];
  amounts: readonly bigint[];
  executionRoutes?: readonly ExecutionRoute[];
  seedShares: bigint;
  maxSupply: bigint;
  minCreatorShares: bigint;
  transaction?: UnsignedCall;
}

export async function checkLaunchReceipt(
  backend: NativeReader,
  receipt: TransactionReceipt,
  account: string,
  expected: Expectations,
  supplied?: TransactionResponse,
) {
  const { provider, manifest } = backend;
  const factory = manifest.contracts.factory;
  const at = { blockTag: receipt.blockNumber };
  const events = receipt.logs.filter(
    (log) => sameAddress(log.address, factory) && log.topics[0] === factoryAbi.getEvent("PortfolioLaunched")!.topicHash,
  );
  const event = events.length === 1 && factoryAbi.parseLog(events[0])?.args;
  if (
    receipt.status !== 1 ||
    !receipt.to ||
    !sameAddress(receipt.to, factory) ||
    !sameAddress(receipt.from, account) ||
    !event ||
    !sameAddress(event.creator, account) ||
    !sameAddress(event.vault, expected.vault) ||
    !sameAddress(event.token, expected.token) ||
    event.outstandingSupply !== expected.seedShares ||
    event.creatorShares < expected.minCreatorShares ||
    event.creatorShares >= expected.seedShares ||
    event.venue !== encodeBytes32String("CLANKER_V5")
  )
    throw new Error("Launch receipt identity verification failed.");

  // A block-tagged call is the end of a block, not the state immediately after
  // this transaction. Establish initial quantities from its successful calldata
  // and factory event; subsequent legitimate trades/deposits must not invalidate it.
  const tx = supplied ?? (await provider.getTransaction(receipt.hash));
  if (
    !tx ||
    tx.hash !== receipt.hash ||
    tx.blockHash !== receipt.blockHash ||
    tx.blockNumber !== receipt.blockNumber ||
    tx.chainId !== BigInt(manifest.chainId) ||
    !tx.to ||
    !sameAddress(tx.to, factory) ||
    !sameAddress(tx.from, account)
  )
    throw new Error("Launch transaction identity verification failed.");
  if (
    expected.transaction &&
    (!sameAddress(tx.to, expected.transaction.to) ||
      tx.value !== expected.transaction.value ||
      tx.data !== expected.transaction.data)
  )
    throw new Error("Launch transaction differs from the reviewed call.");
  const call = factoryAbi.parseTransaction({ data: tx.data });
  if (!call || !["createVaultInKind", "createVaultWithQuote", "createVaultWithRoutes"].includes(call.name))
    throw new Error("Launch calldata verification failed.");
  const [basket, config] = call.args;
  if (
    config.seedShares !== expected.seedShares ||
    config.maxSupply !== expected.maxSupply ||
    config.maxSupply !== BigInt(manifest.maxSupply) ||
    config.minCreatorShares <= 0n ||
    config.minCreatorShares >= config.seedShares ||
    config.seedShares > config.maxSupply ||
    config.minCreatorShares !== expected.minCreatorShares ||
    basket.assets.length !== expected.assets.length ||
    basket.amounts.length !== expected.assets.length ||
    expected.assets.some(
      (asset, i) => !sameAddress(asset, basket.assets[i]) || expected.amounts[i] !== basket.amounts[i],
    )
  )
    throw new Error("Launch input verification failed.");
  const registry = new Contract(factory, FACTORY_ABI, provider);
  const vault = new Contract(expected.vault, VAULT_ABI, provider);
  const [registered, registeredVault, token, assets, pool] = await Promise.all([
    registry.isVault(expected.vault, at),
    registry.vaultOf(expected.token, at),
    vault.token(at),
    vault.constituents(at),
    vault.pool(at),
  ]);
  if (
    !registered ||
    !sameAddress(registeredVault, expected.vault) ||
    !sameAddress(token, expected.token) ||
    event.poolId !==
      poolIdOf({
        currency0: pool.currency0,
        currency1: pool.currency1,
        hooks: pool.hooks,
        fee: Number(pool.fee),
        tickSpacing: Number(pool.tickSpacing),
      }) ||
    ![pool.currency0, pool.currency1].some((a) => sameAddress(a, token)) ||
    ![pool.currency0, pool.currency1].some((a) => sameAddress(a, manifest.settlementToken)) ||
    assets.length !== expected.assets.length ||
    expected.assets.some((asset, i) => !sameAddress(asset, assets[i]))
  )
    throw new Error(
      `Launch mined (${receipt.hash}). Registration verification failed. Inspect the vault before retrying.`,
    );

  if (expected.executionRoutes) {
    const stored = await Promise.all(
      expected.assets.map(async (asset) => decodeExecutionRoute(await vault.executionRoute(asset, at))),
    );
    if (hashValue(stored) !== hashValue(expected.executionRoutes.map(parseExecutionRoute)))
      throw new Error("Stored execution routes differ from the launch commitment.");
  }

  // Historical calls use a block number. Discard their results if the block was replaced.
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block?.hash || block.hash !== receipt.blockHash) throw new Error("Launch receipt block changed.");
  const share = asAddress(expected.token);
  return {
    issuanceModel: "inventory",
    share,
    vault: asAddress(expected.vault),
    factory,
    account: asAddress(account),
    chainId: manifest.chainId,
    hash: receipt.hash,
    block: { number: receipt.blockNumber, hash: block.hash, timestamp: block.timestamp },
    poolId: String(event.poolId),
    ...(manifest.venue === "clanker" && { clankerToken: share }),
  } satisfies LaunchEvidence;
}

export async function recoverLaunchReceipt(
  backend: NativeReader,
  receipt: TransactionReceipt,
  account: string,
  supplied?: TransactionResponse,
) {
  const { provider, manifest } = backend;
  const tx = supplied ?? (await provider.getTransaction(receipt.hash));
  if (
    manifest.venue !== "clanker" ||
    !SUPPORTED_CHAIN_IDS.includes(manifest.chainId) ||
    !tx ||
    tx.chainId !== BigInt(manifest.chainId) ||
    tx.hash !== receipt.hash ||
    tx.blockNumber !== receipt.blockNumber ||
    tx.blockHash !== receipt.blockHash ||
    !tx.to ||
    !sameAddress(tx.to, manifest.contracts.factory) ||
    !sameAddress(tx.from, account)
  )
    throw new Error("Mined launch transaction is unavailable for this deployment.");
  const call = factoryAbi.parseTransaction({ data: tx.data });
  if (!call || !["createVaultInKind", "createVaultWithQuote", "createVaultWithRoutes"].includes(call.name))
    throw new Error("Transaction is not a factory launch.");
  const [basket, config] = call.args;
  const at = { blockTag: receipt.blockNumber };
  const registry = new Contract(manifest.contracts.factory, FACTORY_ABI, provider);
  const vault = await registry.predictVault(account, config.salt, at);
  const events = receipt.logs.filter(
    (log) =>
      sameAddress(log.address, manifest.contracts.factory) &&
      log.topics[0] === factoryAbi.getEvent("PortfolioLaunched")!.topicHash,
  );
  if (events.length !== 1) throw new Error("A unique launch event is required for recovery.");
  const launched = factoryAbi.parseLog(events[0])!.args;
  // Native policy can change after this transaction. Use its event and immutable
  // registration. The journal also checks both predictions against the review.
  const token = launched.token;
  return checkLaunchReceipt(
    backend,
    receipt,
    account,
    {
      vault,
      token,
      assets: basket.assets,
      amounts: basket.amounts,
      ...(call.name === "createVaultWithRoutes" && {
        executionRoutes: Array.from(basket.routes, (route) =>
          decodeExecutionRoute(route as Parameters<typeof decodeExecutionRoute>[0]),
        ),
      }),
      seedShares: config.seedShares,
      maxSupply: config.maxSupply,
      minCreatorShares: config.minCreatorShares,
    },
    tx,
  );
}
