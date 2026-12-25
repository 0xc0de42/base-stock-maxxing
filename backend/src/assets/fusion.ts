import { integer, linkParents, scale, sum, usdc, valueVault, type Fraction, type VaultSpot } from "./spotBacking";
import { BASE_CHAIN_ID } from "../config/constants";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import { withinTimeout } from "../deadline";
import { pinnedBlock } from "./indexedFork";
import { createIdentityReader, registeredRows } from "./registration";
import { createRegistry, type RegistrationPosition, type RegistrationPositions } from "./registry";
import type { RegistryStorage } from "./registryStore";
import { Contract, Interface, JsonRpcProvider, FetchRequest, formatUnits, isError } from "ethers";
import { z } from "zod";
import {
  assetRowSchema,
  err,
  none,
  ok,
  some,
  type BasketSnapshot,
  type AssetRow,
  type AssetObservationContext,
  type ExecutionContext,
  type Result,
} from "@fusion/catalog-contracts";
import {
  FEE_VAULT_ABI,
  FEE_VAULT_FACTORY_ABI,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
  STRATEGY_FACTORY_ABI,
  STRATEGY_VAULT_ABI,
} from "../../../packages/fusion-read/src/indexAbi";
import { VaultWiringError, verifyVaultWiring } from "../../../packages/fusion-read/src/vaultWiring";
import { decodeExecutionRoute } from "../../../packages/fusion-read/src/executionRoutes";
import { readVaultRoute, vaultMarketRatio } from "../../../packages/fusion-read/src/vaultRoutes";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import type { Address, BlockRef } from "../../../packages/fusion-read/src/types";
import { depositFactories, type DepositDeployment } from "./deployment";
import { createImageReader, type ImageRead } from "./images";
import { missing } from "./normalize";
import { decodeRpc, rpcAddress, rpcText, rpcUint, sameAddress, type InvalidRpcData } from "./rpcValues";
export interface FusionReadError {
  code:
    | "RPC_UNAVAILABLE"
    | "RPC_INVALID_DATA"
    | "BLOCK_REPLACED"
    | "REGISTRY_LIMIT"
    | "REGISTRY_INVALID"
    | "REGISTRY_STORAGE";
}
export interface FusionCollection {
  platformVolume24hUsdc?: string;
  valuations?: ReadonlyMap<string, Fraction>;
  directBacking?: Fraction;
  checkpoint?: BlockRef;
  registrationPositions?: RegistrationPositions;
  rows: AssetRow[];
  execution: ExecutionContext;
  enumeration: "complete" | "partial";
  fetchedAtMs: number;
}
export type FusionRead = (
  signal?: AbortSignal,
  phase?: "registry" | "metrics",
  priority?: readonly string[],
) => Promise<Result<FusionCollection, FusionReadError>>;
const launchSchema = z.object({ token: rpcAddress, vault: rpcAddress, creator: rpcAddress });
const namesSchema = z.object({ name: rpcText(256), symbol: rpcText(64) });
const vaultSchema = namesSchema.extend({ creator: rpcAddress, assets: z.array(rpcAddress).min(1).max(10) });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export interface Backing {
  precise?: Fraction;
  amount: bigint;
  valued: number;
  total: number;
}
/** Partial nested backing never becomes a complete NAV. Zero holdings need no price. */
export function sumBacking(values: Array<bigint | undefined>): Backing {
  return {
    amount: values.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n),
    valued: values.filter((value) => value !== undefined).length,
    total: values.length,
  };
}
export function projectFusion(input: {
  address: string;
  name: string;
  symbol: string;
  creator: string;
  supply?: bigint;
  backing: Backing;
  block: BlockRef;
  fetchedAtMs: number;
  execution: ExecutionContext;
  deploymentId: string;
  image?: AssetRow["metadata"]["image"];
}): AssetRow {
  const { backing, block, supply } = input;
  const ref = { number: String(block.number), hash: block.hash };
  const context: AssetObservationContext = {
    source: "fusion",
    fetchedAtMs: input.fetchedAtMs,
    measuredAtMs: some(block.timestamp * 1000),
    block: some(ref),
    derivation: {
      kind: "derived",
      method: "stored-route-spot-backing",
      inputs: [`${input.address}:collateral:${block.hash}`, `${input.address}:totalSupply:${block.hash}`],
    },
  };
  const amount = backing.precise ? usdc(backing.precise) : formatUnits(backing.amount, 6);
  const complete = backing.valued === backing.total;
  const available = <T>(value: T) => ({ status: "available" as const, value, context });
  return assetRowSchema.parse({
    identity: { chainId: BASE_CHAIN_ID, address: input.address },
    execution: input.execution,
    classification: "fusion-portfolio",
    metadata: {
      name: input.name,
      symbol: input.symbol,
      image: input.image ?? none(),
      creator: some({ address: input.creator, role: "creator" }),
      createdAtMs: none(),
    },
    provenance: ["fusion"],
    valuation: {
      primary:
        complete && supply !== undefined && supply > 0n
          ? available({
              amount: backing.precise
                ? usdc(scale(backing.precise, 10n ** 18n, supply))
                : formatUnits((backing.amount * 10n ** 18n) / supply, 6),
              currency: "USDC",
              basis: "nav-per-share",
              valuationMethod: "stored-route-spot-backing",
            })
          : missing("incomplete-valuation"),
      alternatives: [],
    },
    returns: {
      "1h": missing("insufficient-history"),
      "4h": missing("insufficient-history"),
      "12h": missing("insufficient-history"),
      "24h": missing("insufficient-history"),
    },
    supplyValue:
      complete && supply !== undefined
        ? available({
            amount,
            currency: "USDC",
            basis: "share-supply",
            supply: { raw: String(supply), decimals: 18, currency: { chainId: BASE_CHAIN_ID, address: input.address } },
            block: ref,
          })
        : missing("incomplete-valuation"),
    volume24h: missing(),
    holders: missing(),
    capabilities: { status: "unverified", deploymentId: input.deploymentId },
    extension: {
      kind: "fusion",
      backing:
        !backing.valued && !complete
          ? missing("incomplete-valuation")
          : available({
              amount,
              currency: "USDC",
              coverage: complete ? "complete" : "partial",
              valuedConstituents: backing.valued,
              totalConstituents: backing.total,
              block: ref,
              valuationMethod: "stored-route-spot-backing",
            }),
      backingChange7d: missing("insufficient-history"),
    },
  });
}
type RpcSettings = Pick<
  BackendEnv,
  "RPC_URL" | "RPC_REQUEST_TIMEOUT_MS" | "RPC_BATCH_MAX_COUNT" | "RPC_BATCH_STALL_MS"
>;
/** A client of the configured fork. The caller owns it and destroys it. */
export function rpcProvider(config: RpcSettings): JsonRpcProvider {
  const request = new FetchRequest(config.RPC_URL);
  request.timeout = config.RPC_REQUEST_TIMEOUT_MS;
  return new JsonRpcProvider(request, undefined, {
    batchMaxCount: config.RPC_BATCH_MAX_COUNT,
    batchStallTime: config.RPC_BATCH_STALL_MS,
    cacheTimeout: -1,
  });
}
const abis = {
  2: { factory: INDEX_FACTORY_ABI, vault: INDEX_VAULT_ABI },
  5: { factory: FEE_VAULT_FACTORY_ABI, vault: FEE_VAULT_ABI },
  6: { factory: STRATEGY_FACTORY_ABI, vault: STRATEGY_VAULT_ABI },
} satisfies Record<DepositDeployment["executionVersion"], { factory: string[]; vault: string[] }>;

type MarketSnapshot = VaultSpot & { symbol: string; creator: Address; image: AssetRow["metadata"]["image"] };
/** An exhausted budget is routine: the vault gets a turn in a later pass. */
type MarketError = InvalidRpcData | { code: "BUDGET_EXHAUSTED" };
/** Only the serialized nested reader retains completed reads across partial scans. */
export type SpotCache = Map<string, { hash: string; rows: Map<string, MarketSnapshot> }>;

interface FusionReaderOptions {
  /** The fork pin that startup verified. */
  pin: BasePin;
  logger: Logger;
  now?: () => number;
  images?: ImageRead;
  storage?: RegistryStorage;
  snapshots?: SpotCache;
}

/** Bounded account-independent registry scan, with all calls pinned to one confirmed block. */
export function createFusionReader(
  manifest: DepositDeployment,
  provider: JsonRpcProvider,
  {
    pin,
    logger,
    now = Date.now,
    images = createImageReader({ chainId: manifest.chainId }, { logger }),
    storage,
    snapshots,
  }: FusionReaderOptions,
): FusionRead {
  const deploymentId = manifest.contracts.factory.toLowerCase();
  const factories = depositFactories(manifest);
  const indexed = manifest.issuanceModel === "clanker-vault" && manifest.routePolicyVersion === 1;
  const readers = factories.map((factory) =>
    createFactoryReader(factory, provider, { deploymentId, logger, now, images, storage, snapshots }),
  );
  return async (signal = AbortSignal.timeout(20_000), phase, priority) => {
    try {
      if (signal.aborted) return err({ code: "RPC_UNAVAILABLE" });
      if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return err({ code: "RPC_INVALID_DATA" });
      const latest = await provider.getBlock("latest");
      if (!latest?.hash || !Number.isSafeInteger(latest.number) || latest.number < manifest.deploymentBlock)
        return err({ code: "RPC_INVALID_DATA" });
      const block = { number: latest.number, hash: latest.hash, timestamp: latest.timestamp };
      const [origin, pinned] = await Promise.all([
        provider.getBlock(manifest.deploymentBlock),
        indexed ? provider.getBlock(pin.blockNumber) : undefined,
      ]);
      if (!origin?.hash || (indexed && pinned?.hash !== pin.blockHash)) return err({ code: "RPC_INVALID_DATA" });
      const execution: ExecutionContext =
        manifest.chainId === BASE_CHAIN_ID
          ? { kind: "source-chain" }
          : {
              kind: "fork",
              chainId: manifest.chainId,
              sourceChainId: BASE_CHAIN_ID,
              instanceId: `${deploymentId}:${origin.hash}`.slice(0, 128),
              forkBlock: indexed ? pinnedBlock(pin) : { number: String(origin.number), hash: origin.hash },
            };
      // Resolve one head and one fork identity for the entire discovery snapshot.
      // Each registry still checks its own wiring and uses its own ABI and scan range.
      const results = await Promise.all(readers.map((read) => read({ block, execution, signal, phase, priority })));
      // An unavailable primary must never turn an indexed deployment into a history-only catalog.
      if (indexed && results[0].kind === "error") return results[0];
      if (results.length === 1 && !indexed) return results[0];
      if (
        results.some((result) => result.kind === "error" && result.error.code === "BLOCK_REPLACED") ||
        (await provider.getBlock(block.number))?.hash !== block.hash
      )
        return err({ code: "BLOCK_REPLACED" });

      const rows: AssetRow[] = [];
      const valuations = new Map<string, Fraction>();
      const registrationPositions = new Map<string, RegistrationPosition>();
      const seen = new Set<string>();
      let enumeration: FusionCollection["enumeration"] = "complete";
      for (const [i, result] of results.entries()) {
        if (result.kind === "error") {
          enumeration = "partial";
          continue;
        }
        if (result.value.enumeration === "partial") enumeration = "partial";
        for (const row of result.value.rows) {
          const key = row.identity.address.toLowerCase();
          if (seen.has(key) || row.extension.kind !== "fusion") return err({ code: "RPC_INVALID_DATA" });
          seen.add(key);
          rows.push({ ...row, extension: { ...row.extension, factory: factories[i].contracts.factory } });
          const valuation = result.value.valuations?.get(key);
          if (valuation) valuations.set(key, valuation);
          const position = result.value.registrationPositions?.get(key);
          if (position) registrationPositions.set(key, position);
        }
      }
      if (results.every((result) => result.kind === "error")) return results[0];
      const directBacking = sum(
        results.flatMap((r) => (r.kind === "ok" && r.value.directBacking ? [r.value.directBacking] : [])),
      );
      return ok({
        rows,
        valuations,
        directBacking,
        registrationPositions,
        enumeration,
        execution,
        checkpoint: block,
        fetchedAtMs: now(),
      });
    } catch (error) {
      logger.warn("catalog.fusion.failed", { factory: manifest.contracts.factory, error });
      return err({ code: "RPC_UNAVAILABLE" });
    }
  };
}

interface FactoryReaderOptions extends Omit<FusionReaderOptions, "pin"> {
  /** The primary deployment, which can differ from the factory being read. */
  deploymentId: string;
  now: () => number;
  images: ImageRead;
}

/** One pass over one factory. Every factory of a snapshot reads the same block. */
interface FactoryRead {
  block: BlockRef;
  execution: ExecutionContext;
  signal: AbortSignal;
  phase?: "registry" | "metrics";
  /** The vaults to value first. */
  priority?: readonly string[];
}

function createFactoryReader(
  manifest: DepositDeployment,
  provider: JsonRpcProvider,
  { deploymentId, logger, now, images, storage, snapshots }: FactoryReaderOptions,
) {
  const feeVault = manifest.issuanceModel === "clanker-vault";
  const { vault: vaultAbi, factory: factoryAbi } = abis[manifest.executionVersion];
  const factoryInterface = new Interface(factoryAbi);
  const event = factoryInterface.getEvent("PortfolioCreated");
  // defect: the ABIs are constants in this repository, and each factory ABI declares this event
  if (!event) throw new Error("PortfolioCreated is missing from the factory ABI");
  const scan = createRegistry(provider, {
    factory: manifest.contracts.factory,
    deploymentBlock: manifest.deploymentBlock,
    topic: event.topicHash,
    decode: (log) => {
      const args = factoryInterface.parseLog(log)?.args;
      const launch = decodeRpc(launchSchema, { token: args?.token, vault: args?.vault, creator: args?.creator });
      if (launch.kind === "error") return launch;
      const { token, vault, creator } = launch.value;
      return same(token, vault) ? ok({ vault, creator }) : err({ code: "RPC_INVALID_DATA" });
    },
    logger,
    storage,
  });
  const identities = createIdentityReader<{ vault: Address; creator: Address }>(deploymentId, logger);
  const readImage = (vault: Contract, at: { blockTag: number }) =>
    vault
      .metadataURI(at)
      .then((uri: unknown) => images(uri))
      .catch((error: unknown) => {
        logger.debug("catalog.image.failed", { vault: vault.target, error });
        return none<string>();
      });
  let lastValuationVault: string | undefined;
  return async ({
    block,
    execution,
    signal,
    phase,
    priority,
  }: FactoryRead): Promise<Result<FusionCollection, FusionReadError>> => {
    try {
      if (block.number < manifest.deploymentBlock) return err({ code: "RPC_INVALID_DATA" });
      const at = { blockTag: block.number };
      const factory = new Contract(manifest.contracts.factory, factoryInterface, provider);
      // An earlier factory takes no launches, so its preview may be out of date or no longer funded.
      const active = manifest.contracts.factory.toLowerCase() === deploymentId;
      if (active && manifest.issuanceModel === "clanker-vault" && manifest.routePolicyVersion === 1) {
        await verifyVaultWiring(provider, manifest, block.number);
      } else {
        const [model, version, implementation, settlement, executor] = await Promise.all([
          factory.issuanceModel(at),
          factory.executionVersion(at),
          factory.implementation(at),
          factory.settlementToken(at),
          factory.executor(at),
        ]);
        if (
          model !== manifest.issuanceModel ||
          version !== BigInt(manifest.executionVersion) ||
          !sameAddress(implementation, manifest.contracts.implementation) ||
          !sameAddress(settlement, manifest.settlementToken) ||
          !sameAddress(executor, manifest.contracts.executor)
        )
          return err({ code: "RPC_INVALID_DATA" });
      }
      const scanned = await scan(block, signal);
      if (scanned.kind === "error") return scanned;
      const registered = (rows: AssetRow[]) => registeredRows(rows, scanned.value.entries, (item) => item.vault);
      let { enumeration } = scanned.value;
      if (phase === "registry") {
        const result = await identities(
          scanned.value.entries,
          execution,
          async ({ vault: share, creator }) => {
            const vault = new Contract(share, vaultAbi, provider);
            const [registered, mapped, ownFactory, owner, name, symbol, ownExecutor, ownSettlement, image] =
              await Promise.all([
                factory.isVault(share, at),
                factory.vaultOf(share, at),
                vault.factory(at),
                vault.creator(at),
                vault.name(at),
                vault.symbol(at),
                vault.executor(at),
                vault.settlementToken(at),
                withinTimeout(readImage(vault, at), 250, none<string>(), signal),
              ]);
            if (
              registered !== true ||
              !sameAddress(mapped, share) ||
              !sameAddress(ownFactory, manifest.contracts.factory) ||
              !sameAddress(owner, creator) ||
              !sameAddress(ownExecutor, manifest.contracts.executor) ||
              !sameAddress(ownSettlement, manifest.settlementToken)
            )
              return err({ code: "RPC_INVALID_DATA" });
            const names = decodeRpc(namesSchema, { name, symbol });
            return names.kind === "error" ? names : ok({ ...names.value, address: share, creator, image });
          },
          signal,
        );
        if ((await provider.getBlock(block.number))?.hash !== block.hash) return err({ code: "BLOCK_REPLACED" });
        return ok({
          ...registered(result.rows),
          execution,
          enumeration: result.partial ? "partial" : enumeration,
          fetchedAtMs: now(),
          checkpoint: block,
        });
      }
      const registry = [...new Set(scanned.value.entries.map((entry) => entry.value.vault.toLowerCase()))];
      const markets = new Map<string, MarketSnapshot>();
      const previous = snapshots?.get(manifest.contracts.factory);
      const creators = new Map(scanned.value.entries.map((e) => [e.value.vault.toLowerCase(), e.value.creator]));
      const unread: { vault: string; error: unknown }[] = [];
      // Unknown quantities must never turn into zero collateral.
      const optionalUint = async (vault: string, read: Promise<unknown>) => {
        try {
          const quantity = decodeRpc(rpcUint, await read);
          if (quantity.kind === "ok") return quantity.value;
          unread.push({ vault, error: quantity.error });
        } catch (error) {
          unread.push({ vault, error });
        }
        return undefined;
      };
      // Fee-vault routes belong to the executor and may recur across hundreds of vaults.
      // Cache only within this factory and canonical head. Legacy routes are vault-specific.
      const prices = new Map<string, Promise<Fraction | undefined>>();
      const readPrice = async (asset: Address, vault: Contract): Promise<Fraction | undefined> => {
        const quote = manifest.settlementToken;
        const route = feeVault
          ? await readVaultRoute(provider, manifest.contracts.factory, manifest.contracts.executor, quote, asset, block)
          : decodeExecutionRoute(await vault.executionRoute(asset, at));
        if (
          route.kind === "index" ||
          (route.kind === "v3" &&
            (!same(route.tokens[0], quote) || !same(route.tokens[route.tokens.length - 1], asset)))
        )
          return;
        const ratio = await vaultMarketRatio(provider, quote, asset, route, block);
        if (ratio && ratio.numerator > 0n && ratio.denominator > 0n)
          return { n: ratio.denominator, d: ratio.numerator };
      };
      const readMarket = async (key: string): Promise<Result<MarketSnapshot, MarketError>> => {
        if (signal.aborted) return err({ code: "BUDGET_EXHAUSTED" });
        const cached = previous?.hash === block.hash ? previous.rows.get(key) : undefined;
        if (cached && same(cached.creator, creators.get(key) ?? "")) return ok(cached);
        const vault = new Contract(key, vaultAbi, provider);
        const [registered, mapped, name, symbol, creator, supply, assets, ownFactory, ownExecutor, ownSettlement] =
          await Promise.all([
            factory.isVault(key, at),
            factory.vaultOf(key, at),
            vault.name(at),
            vault.symbol(at),
            vault.creator(at),
            optionalUint(key, vault.totalSupply(at)),
            vault.constituents(at),
            vault.factory(at),
            vault.executor(at),
            vault.settlementToken(at),
          ]);
        const decoded = decodeRpc(vaultSchema, { name, symbol, creator, assets });
        if (decoded.kind === "error") return decoded;
        const { assets: constituents, ...identity } = decoded.value;
        if (
          registered !== true ||
          !sameAddress(mapped, key) ||
          !same(identity.creator, creators.get(key) ?? "") ||
          !sameAddress(ownFactory, manifest.contracts.factory) ||
          !sameAddress(ownExecutor, manifest.contracts.executor) ||
          !sameAddress(ownSettlement, manifest.settlementToken) ||
          new Set(constituents.map((asset) => asset.toLowerCase())).size !== constituents.length
        )
          return err({ code: "RPC_INVALID_DATA" });
        const positions: VaultSpot["positions"] = [];
        for (const asset of constituents) {
          if (signal.aborted) return err({ code: "BUDGET_EXHAUSTED" });
          const [quantity, child] = await Promise.all([
            optionalUint(key, vault.collateralBalance(asset, at)),
            same(asset, manifest.settlementToken) ? false : factory.isVault(asset, at),
          ]);
          if (same(asset, manifest.settlementToken)) {
            positions.push({
              kind: "token",
              address: asset,
              quantity,
              value: quantity === undefined ? undefined : integer(quantity),
            });
          } else if (child === true) {
            positions.push({ kind: "child", address: asset, quantity });
          } else {
            let value: Fraction | undefined;
            if (quantity === 0n) value = integer(0n);
            else if (quantity !== undefined) {
              try {
                const pending = prices.get(asset) ?? readPrice(asset, vault);
                if (feeVault) prices.set(asset, pending);
                const price = await pending;
                if (price) value = scale(price, quantity, 1n);
              } catch (error) {
                unread.push({ vault: key, error });
              }
            }
            positions.push({ kind: "token", address: asset, quantity, value });
          }
        }
        let depth = 0,
          legs = positions.length;
        if (feeVault) {
          const [cash, level, count] = await Promise.all([
            optionalUint(key, vault.cashBalance(at)),
            optionalUint(key, vault.nestingDepth(at)),
            optionalUint(key, vault.executionLegCount(at)),
          ]);
          depth = Number(level);
          legs = Number(count);
          if (cash !== 0n)
            positions.push({
              kind: "cash",
              address: manifest.settlementToken,
              quantity: cash,
              value: cash === undefined ? undefined : integer(cash),
            });
        }
        const image = await withinTimeout(readImage(vault, at), 250, none<string>(), signal);
        return ok({ ...identity, address: key, image, supply, positions, depth, legs });
      };
      const rows: AssetRow[] = [];
      // New launches prepend to the registry. Resume by address so they cannot
      // push older vaults out of each successive metrics budget.
      const offset = phase === "metrics" && lastValuationVault ? registry.indexOf(lastValuationVault) + 1 : 0;
      const rotated = [...registry.slice(offset), ...registry.slice(0, offset)];
      // Reserve a worker in each wave for the rotating backlog. A busy viewport
      // must not prevent older vaults from ever receiving a valuation.
      const registeredKeys = new Set(registry);
      const preferred = new Set(priority?.map((key) => key.toLowerCase()).filter((key) => registeredKeys.has(key)));
      const backlog = rotated.filter((key) => !preferred.has(key));
      const queue: string[] = [];
      let cursor = 0;
      for (const key of preferred) {
        queue.push(key);
        if (queue.length % 4 === 3 && cursor < backlog.length) queue.push(backlog[cursor++]);
      }
      queue.push(...backlog.slice(cursor));
      let started = 0,
        settled = 0;
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          while (started < queue.length) {
            if (signal.aborted) {
              enumeration = "partial";
              return;
            }
            const vault = queue[started++];
            try {
              const market = await readMarket(vault);
              if (market.kind === "ok") markets.set(vault, market.value);
              else if (market.error.code !== "BUDGET_EXHAUSTED") unread.push({ vault, error: market.error });
            } catch (error) {
              unread.push({ vault, error });
            }
            if (!markets.has(vault)) {
              enumeration = "partial";
              if (signal.aborted) return;
            }
            settled++;
          }
        }),
      );
      if (unread.length)
        logger.warn("catalog.fusion.partial", {
          factory: manifest.contracts.factory,
          count: unread.length,
          ...unread[0],
        });
      const baskets = new Map<string, { name: string; basket: BasketSnapshot }>();
      const direct: Fraction[] = [];
      const valuations = new Map<string, Fraction>();
      for (const market of markets.values()) {
        const value = valueVault(market, markets, { number: String(block.number), hash: block.hash });
        const backing = {
          amount: value.total.n / value.total.d,
          precise: value.total,
          total: market.positions.length,
          valued: value.basket ? value.valued : 0,
        };
        direct.push(value.direct);
        const row = projectFusion({ ...market, backing, block, fetchedAtMs: now(), execution, deploymentId });
        if (row.extension.kind === "fusion" && value.basket) {
          row.extension.basket = value.basket;
          if (backing.valued === backing.total) valuations.set(market.address, value.total);
          baskets.set(market.address, { name: market.name, basket: value.basket });
        } else enumeration = "partial";
        rows.push(row);
      }
      linkParents(baskets);
      rows.sort((a, b) => a.identity.address.localeCompare(b.identity.address));
      if ((await provider.getBlock(block.number))?.hash !== block.hash) return err({ code: "BLOCK_REPLACED" });
      if (snapshots) {
        const complete = new Map<string, MarketSnapshot>();
        for (const [key, market] of markets) {
          if (
            market.supply !== undefined &&
            baskets.has(key) &&
            market.positions.every((p) => p.quantity !== undefined && (p.kind === "child" || p.value !== undefined))
          ) {
            complete.set(key, market);
          }
        }
        snapshots.set(manifest.contracts.factory, { hash: block.hash, rows: complete });
      }
      if (phase === "metrics" && started) {
        // Allow interrupted reads another turn, but advance even if the entire first wave timed out.
        const processed = queue.slice(0, settled || started);
        lastValuationVault = processed.reverse().find((key) => !preferred.has(key)) ?? lastValuationVault;
      }
      return ok({
        ...registered(rows),
        valuations,
        directBacking: sum(direct),
        execution,
        enumeration,
        fetchedAtMs: now(),
        checkpoint: block,
      });
    } catch (error) {
      logger.warn("catalog.fusion.failed", { factory: manifest.contracts.factory, error });
      const invalid =
        error instanceof TypeError ||
        error instanceof SyntaxError ||
        error instanceof VaultWiringError ||
        isError(error, "BAD_DATA") ||
        isError(error, "CALL_EXCEPTION");
      return err({ code: invalid ? "RPC_INVALID_DATA" : "RPC_UNAVAILABLE" });
    }
  };
}
