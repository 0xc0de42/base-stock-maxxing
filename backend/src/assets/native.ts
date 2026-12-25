import { createIdentityReader, registeredRows } from "./registration";
import { createRegistry } from "./registry";
import type { RegistryStorage } from "./registryStore";
import { Contract, Interface, encodeBytes32String, type AbstractProvider } from "ethers";
import { z } from "zod";
import {
  assetRowSchema,
  err,
  ok,
  some,
  none,
  type AssetRow,
  type ExecutionContext,
  type Result,
} from "@fusion/catalog-contracts";
import { NATIVE_FACTORY_ABI, NATIVE_VAULT_ABI } from "../../../packages/fusion-read/src/nativeAbi";
import { decodeExecutionRoute } from "../../../packages/fusion-read/src/executionRoutes";
import {
  BASE_POOL_MANAGER,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
  validKey,
} from "../../../packages/fusion-read/src/spot";
import type { Address, BlockRef, ExecutionRoute, PoolKey } from "../../../packages/fusion-read/src/types";
import { projectFusion, sumBacking, type Backing, type FusionRead } from "./fusion";
import { integer, scale, usdc, type Fraction } from "./spotBacking";
import { assessConstituent } from "../../../packages/fusion-read/src/constituent";
import { registeredLaunchSpot } from "../../../packages/fusion-read/src/registeredSpot";
import type { DeploymentManifest } from "../../../packages/fusion-read/src/types";
import { createLaunchHints } from "./launchHints";
import { createImageReader, type ImageRead } from "./images";
import { missing } from "./normalize";
import type { NativeDeployment } from "./deployment";
import { BASE_CHAIN_ID } from "../config/constants";
import type { Logger } from "../config/logger";
import { decodeRpc, rpcAddress, rpcText, rpcUint, sameAddress, type InvalidRpcData } from "./rpcValues";
const launchSchema = z.object({ token: rpcAddress, vault: rpcAddress, creator: rpcAddress });
const poolSchema = z.object({
  currency0: rpcAddress,
  currency1: rpcAddress,
  hooks: rpcAddress,
  fee: z.bigint().transform(Number),
  tickSpacing: z.bigint().transform(Number),
});
const vaultSchema = z.object({
  assets: z.array(rpcAddress).max(10),
  supply: rpcUint,
  inventory: rpcUint,
  cap: rpcUint,
  accumulation: rpcUint,
  retirement: rpcUint,
  /** Creator, accumulation and retirement. */
  pending: z.tuple([rpcUint, rpcUint, rpcUint]),
  pool: poolSchema,
});
const tokenSchema = z.object({
  name: rpcText(256),
  symbol: rpcText(64),
  decimals: z.literal(18n),
  totalSupply: rpcUint,
});
/** ethers returns a struct as an array with named getters. */
const poolFields = ({ currency0, currency1, hooks, fee, tickSpacing }: Record<keyof PoolKey, unknown>) => ({
  currency0,
  currency1,
  hooks,
  fee,
  tickSpacing,
});
const ERC20 = [
  "function name() view returns(string)",
  "function symbol() view returns(string)",
  "function decimals() view returns(uint8)",
  "function totalSupply() view returns(uint256)",
];
interface Market {
  token: Address;
  vault: Address;
  creator: Address;
  supply: bigint;
  totalSupply: bigint;
  name: string;
  symbol: string;
  assets: Address[];
  amounts: bigint[];
  cash: bigint;
  pool: PoolKey;
}
/** Native primary value is traded spot; backing NAV remains an explicitly different observation. */
export function projectNative(
  input: Parameters<typeof projectFusion>[0] & { spot: bigint | Fraction | undefined; totalSupply: bigint },
): AssetRow {
  // Spot is raw USDC per whole share. Retain a fractional base unit until transport
  // formatting; total supply must never multiply an already-rounded token price.
  const spot = typeof input.spot === "bigint" ? integer(input.spot) : input.spot;
  const row = projectFusion({
      ...input,
      backing: { ...input.backing, precise: input.backing.precise ?? integer(input.backing.amount) },
    }),
    nav = row.valuation.primary;
  const backingMethod = "native-registered-and-stored-route-backing";
  if (nav.status === "available" || nav.status === "stale") {
    nav.value.valuationMethod = backingMethod;
    if (nav.context.derivation.kind === "derived") nav.context.derivation.method = backingMethod;
  }
  if (
    row.extension.kind === "fusion" &&
    (row.extension.backing.status === "available" || row.extension.backing.status === "stale")
  ) {
    row.extension.backing.value.valuationMethod = backingMethod;
    if (row.extension.backing.context.derivation.kind === "derived")
      row.extension.backing.context.derivation.method = backingMethod;
  }
  const context = {
    source: "fusion" as const,
    fetchedAtMs: input.fetchedAtMs,
    measuredAtMs: some(input.block.timestamp * 1000),
    block: some({ number: String(input.block.number), hash: input.block.hash }),
    derivation: {
      kind: "derived" as const,
      method: "native-pool-spot",
      inputs: [`${input.address}:pool:${input.block.hash}`],
    },
  };
  row.valuation = {
    primary:
      spot === undefined
        ? missing("not-reported")
        : {
            status: "available",
            context,
            value: { amount: usdc(spot), currency: "USDC", basis: "market-price", valuationMethod: "native-pool-spot" },
          },
    alternatives: [nav],
  };
  row.supplyValue =
    spot === undefined
      ? missing("not-reported")
      : {
          status: "available",
          context,
          value: {
            amount: usdc(scale(spot, input.totalSupply, 10n ** 18n)),
            currency: "USDC",
            basis: "total-supply",
            supply: {
              raw: String(input.totalSupply),
              decimals: 18,
              currency: { chainId: BASE_CHAIN_ID, address: input.address },
            },
            block: { number: String(input.block.number), hash: input.block.hash },
          },
        };
  return assetRowSchema.parse(row);
}
interface NativeReaderOptions {
  logger: Logger;
  now?: () => number;
  approved?: NativeDeployment[];
  images?: ImageRead;
  storage?: RegistryStorage;
}

/** Public read only. Supports both native factory generations without enabling launch creation. */
export function createNativeFusionReader(
  manifest: NativeDeployment,
  provider: AbstractProvider,
  {
    logger,
    now = Date.now,
    approved = [],
    images = createImageReader({ chainId: manifest.chainId }, { logger }),
    storage,
  }: NativeReaderOptions,
): FusionRead {
  const iface = new Interface(NATIVE_FACTORY_ABI),
    event = iface.getEvent("PortfolioLaunched");
  // defect: the ABI is a constant in this repository, and it declares this event
  if (!event) throw new Error("PortfolioLaunched is missing from the factory ABI");
  const scan = createRegistry(provider, {
    factory: manifest.contracts.factory,
    deploymentBlock: manifest.deploymentBlock,
    topic: event.topicHash,
    decode: (log) => {
      const args = iface.parseLog(log)?.args;
      return decodeRpc(launchSchema, { token: args?.token, vault: args?.vault, creator: args?.creator });
    },
    logger,
    storage,
  });
  const identities = createIdentityReader<{ token: Address; vault: Address; creator: Address }>(
    manifest.contracts.factory.toLowerCase(),
    logger,
  );
  let nextStart = 0;
  return async (signal = AbortSignal.timeout(20_000), phase) => {
    const hints = createLaunchHints(signal);
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return err({ code: "RPC_INVALID_DATA" });
      const header = await provider.getBlock("latest"),
        origin = await provider.getBlock(manifest.deploymentBlock);
      if (!header?.hash || !origin?.hash || header.number < manifest.deploymentBlock)
        return err({ code: "RPC_INVALID_DATA" });
      const block: BlockRef = { number: header.number, hash: header.hash, timestamp: header.timestamp },
        at = { blockTag: block.number };
      const deploymentId = manifest.contracts.factory.toLowerCase();
      const execution: ExecutionContext =
        manifest.chainId === BASE_CHAIN_ID
          ? { kind: "source-chain" }
          : {
              kind: "fork",
              chainId: manifest.chainId,
              sourceChainId: BASE_CHAIN_ID,
              instanceId: `${deploymentId}:${origin.hash}`.slice(0, 128),
              forkBlock: { number: String(origin.number), hash: origin.hash },
            };
      const c = manifest.contracts,
        factory = new Contract(c.factory, NATIVE_FACTORY_ABI, provider);
      const [implementation, adapter, executor, settlement, cap] = await Promise.all([
        factory.implementation(at),
        factory.launchAdapter(at),
        factory.executor(at),
        factory.settlementToken(at),
        factory.maxSupply(at),
      ]);
      if (
        !sameAddress(implementation, c.implementation) ||
        !sameAddress(adapter, c.adapter) ||
        !sameAddress(executor, c.executor) ||
        !sameAddress(settlement, manifest.settlementToken) ||
        cap !== BigInt(manifest.maxSupply)
      )
        return err({ code: "RPC_INVALID_DATA" });
      if (manifest.executionVersion === 2 && (await factory.executionVersion(at)) !== 2n)
        return err({ code: "RPC_INVALID_DATA" });
      const implementationContract = new Contract(c.implementation, NATIVE_VAULT_ABI, provider);
      const adapterContract = new Contract(
        c.adapter,
        ["function poolManager() view returns(address)", "function venue() view returns(bytes32)"],
        provider,
      );
      const managerAbi = ["function manager() view returns(address)"];
      const [guard, custody, manager, executorManager, custodyManager, venue] = await Promise.all([
        implementationContract.priceGuard(at),
        implementationContract.inventoryCustody(at),
        adapterContract.poolManager(at),
        new Contract(c.executor, managerAbi, provider).manager(at),
        new Contract(c.inventory, managerAbi, provider).manager(at),
        adapterContract.venue(at),
      ]);
      const expectedManager = manifest.native.poolManager ?? manifest.native.manager;
      if (
        !expectedManager ||
        !sameAddress(guard, c.guard) ||
        !sameAddress(custody, c.inventory) ||
        !sameAddress(manager, expectedManager) ||
        !sameAddress(executorManager, expectedManager) ||
        !sameAddress(custodyManager, expectedManager) ||
        (manifest.chainId === BASE_CHAIN_ID && !sameAddress(manager, BASE_POOL_MANAGER)) ||
        venue !== encodeBytes32String("CLANKER_V5")
      )
        return err({ code: "RPC_INVALID_DATA" });
      const scanned = await scan(block, signal);
      if (scanned.kind === "error") return scanned;
      const registered = (rows: AssetRow[]) => registeredRows(rows, scanned.value.entries, (item) => item.token);
      let { enumeration } = scanned.value;
      if (phase === "registry") {
        const result = await identities(
          scanned.value.entries,
          execution,
          async ({ token, vault, creator }) => {
            const v = new Contract(vault, NATIVE_VAULT_ABI, provider);
            const share = new Contract(token, ERC20, provider);
            const [
              registered,
              mapped,
              ownFactory,
              ownToken,
              owner,
              funded,
              name,
              symbol,
              decimals,
              ownExecutor,
              ownAdapter,
              ownGuard,
              ownCustody,
            ] = await Promise.all([
              factory.isVault(vault, at),
              factory.vaultOf(token, at),
              v.factory(at),
              v.token(at),
              v.creator(at),
              v.funded(at),
              share.name(at),
              share.symbol(at),
              share.decimals(at),
              v.executor(at),
              v.launchAdapter(at),
              v.priceGuard(at),
              v.inventoryCustody(at),
            ]);
            if (
              registered !== true ||
              !sameAddress(mapped, vault) ||
              !sameAddress(ownFactory, c.factory) ||
              !sameAddress(ownToken, token) ||
              !sameAddress(owner, creator) ||
              funded !== true ||
              decimals !== 18n ||
              !sameAddress(ownExecutor, c.executor) ||
              !sameAddress(ownAdapter, c.adapter) ||
              !sameAddress(ownGuard, c.guard) ||
              !sameAddress(ownCustody, c.inventory)
            )
              return err({ code: "RPC_INVALID_DATA" });
            return ok({ address: token, creator, name, symbol });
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
      const candidates = new Map(scanned.value.entries.map((entry) => [entry.value.token.toLowerCase(), entry.value]));
      const markets = new Map<string, Market>();
      const unread: { vault: string; error: unknown }[] = [];
      const readMarket = async (
        candidate: Pick<Market, "token" | "vault" | "creator">,
      ): Promise<Result<Market, InvalidRpcData>> => {
        const v = new Contract(candidate.vault, NATIVE_VAULT_ABI, provider);
        const [
          registered,
          registeredVault,
          token,
          ownFactory,
          funded,
          creator,
          assets,
          supply,
          inventory,
          cap,
          ownExecutor,
          ownAdapter,
          ownGuard,
          ownCustody,
          accumulation,
          retirement,
          pending,
          ownPool,
        ] = await Promise.all([
          factory.isVault(candidate.vault, at),
          factory.vaultOf(candidate.token, at),
          v.token(at),
          v.factory(at),
          v.funded(at),
          v.creator(at),
          v.constituents(at),
          v.outstandingSupply(at),
          v.inventory(at),
          v.maxSupply(at),
          v.executor(at),
          v.launchAdapter(at),
          v.priceGuard(at),
          v.inventoryCustody(at),
          v.accumulationCash(at),
          v.retirementCash(at),
          v.pendingRevenue(at),
          v.pool(at),
        ]);
        const decoded = decodeRpc(vaultSchema, {
          assets,
          supply,
          inventory,
          cap,
          accumulation,
          retirement,
          pending,
          pool: poolFields(ownPool),
        });
        if (decoded.kind === "error") return decoded;
        const own = decoded.value;
        if (
          registered !== true ||
          funded !== true ||
          !sameAddress(registeredVault, candidate.vault) ||
          !sameAddress(token, candidate.token) ||
          !sameAddress(ownFactory, c.factory) ||
          !sameAddress(creator, candidate.creator) ||
          !sameAddress(ownExecutor, c.executor) ||
          !sameAddress(ownAdapter, c.adapter) ||
          !sameAddress(ownGuard, c.guard) ||
          !sameAddress(ownCustody, c.inventory) ||
          own.cap !== BigInt(manifest.maxSupply) ||
          own.inventory + own.supply !== own.cap
        )
          return err({ code: "RPC_INVALID_DATA" });
        const share = new Contract(candidate.token, ERC20, provider);
        const [name, symbol, decimals, totalSupply] = await Promise.all([
          share.name(at),
          share.symbol(at),
          share.decimals(at),
          share.totalSupply(at),
        ]);
        const facts = decodeRpc(tokenSchema, { name, symbol, decimals, totalSupply });
        if (facts.kind === "error") return facts;
        const balances = await Promise.all(own.assets.map((asset) => v.collateralBalance(asset, at)));
        const amounts = decodeRpc(z.array(rpcUint), balances);
        if (amounts.kind === "error") return amounts;
        return ok({
          ...candidate,
          name: facts.value.name,
          symbol: facts.value.symbol,
          supply: own.supply,
          totalSupply: facts.value.totalSupply,
          assets: own.assets,
          amounts: amounts.value,
          cash: own.accumulation + own.retirement + own.pending[1] + own.pending[2],
          pool: validKey(own.pool),
        });
      };
      // Give valuation its own time even when there are many registered vaults.
      // Start successive passes at the first untouched vault.
      const all = [...candidates];
      const offset = phase === "metrics" && all.length ? nextStart % all.length : 0;
      const remaining = [...all.slice(offset), ...all.slice(0, offset)].values();
      const readBudget = phase === "metrics" ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : signal;
      let touched = 0;
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          for (const [key, candidate] of remaining) {
            if (readBudget.aborted) {
              enumeration = "partial";
              break;
            }
            touched++;
            try {
              const market = await readMarket(candidate);
              if (market.kind === "ok") markets.set(key, market.value);
              else unread.push({ vault: candidate.vault, error: market.error });
            } catch (error) {
              unread.push({ vault: candidate.vault, error });
            }
            if (!markets.has(key)) enumeration = "partial";
          }
        }),
      );
      if (phase === "metrics") nextStart = offset + touched;
      const readManifest: DeploymentManifest = manifest;
      const registeredPrices = new Map<
        string,
        Promise<import("../../../packages/fusion-read/src/spot").SpotRatio | undefined>
      >();
      const registeredSpot = (asset: Address) => {
        let found = registeredPrices.get(asset.toLowerCase());
        if (!found) {
          found = (async () => {
            signal?.throwIfAborted();
            const { legacyPool, pricingPool } = await assessConstituent(
              provider,
              readManifest,
              asset,
              block,
              [],
              approved,
              hints,
            );
            const states = await readV4SpotStates(provider, BASE_POOL_MANAGER, pricingPool ? [pricingPool] : [], block);
            return registeredLaunchSpot(
              provider,
              manifest.settlementToken,
              asset,
              block,
              legacyPool,
              pricingPool,
              states,
            );
          })();
          registeredPrices.set(asset.toLowerCase(), found);
        }
        return found;
      };
      const readRoute = async (vault: Contract, asset: Address): Promise<Result<ExecutionRoute, InvalidRpcData>> => {
        if (manifest.executionVersion === 2) return ok(decodeExecutionRoute(await vault.executionRoute(asset, at)));
        const pools = decodeRpc(z.array(poolSchema), Array.from(await vault.route(asset, at), poolFields));
        return pools.kind === "error" ? pools : ok({ kind: "v4", pools: pools.value.map(validKey) });
      };
      const backing = async (market: Market, path: Set<string>): Promise<Backing> => {
        const next = new Set([...path, market.token.toLowerCase()]);
        const values: Array<bigint | undefined> = [];
        const vault = new Contract(market.vault, NATIVE_VAULT_ABI, provider);
        for (let i = 0; i < market.assets.length; i++) {
          if (signal?.aborted) {
            values.push(...market.assets.slice(i).map(() => undefined));
            break;
          }
          const asset = market.assets[i],
            amount = market.amounts[i],
            key = asset.toLowerCase();
          if (!amount || sameAddress(asset, manifest.settlementToken)) {
            values.push(amount);
            continue;
          }
          try {
            // Registry mapping also protects nested portfolios outside the bounded event window.
            const registeredVault = decodeRpc(rpcAddress, await factory.vaultOf(asset, at));
            if (registeredVault.kind === "error") {
              unread.push({ vault: market.vault, error: registeredVault.error });
              values.push(undefined);
              continue;
            }
            if (candidates.has(key) || BigInt(registeredVault.value) !== 0n) {
              const child = markets.get(key);
              if (!child || next.has(key) || next.size > 4 || child.supply === 0n) {
                values.push(undefined);
                continue;
              }
              const nested = await backing(child, next);
              values.push(nested.valued === nested.total ? (amount * nested.amount) / child.supply : undefined);
              continue;
            }
            const stored = await readRoute(vault, asset);
            if (stored.kind === "error") {
              unread.push({ vault: market.vault, error: stored.error });
              values.push(undefined);
              continue;
            }
            const route = stored.value;
            let ratio =
              route.kind === "v3"
                ? sameAddress(route.tokens[0], manifest.settlementToken) &&
                  sameAddress(route.tokens[route.tokens.length - 1], asset)
                  ? await storedV3Spot(provider, route, block)
                  : undefined
                : spotRatioForRoute(
                    manifest.settlementToken,
                    asset,
                    route.pools,
                    await readV4SpotStates(provider, expectedManager, route.pools, block),
                  );
            if (route.kind === "v4" && route.pools.length === 0 && sameAddress(expectedManager, BASE_POOL_MANAGER))
              ratio = await registeredSpot(asset);
            values.push(ratio && ratio.numerator > 0n ? (amount * ratio.denominator) / ratio.numerator : undefined);
          } catch (error) {
            unread.push({ vault: market.vault, error });
            values.push(undefined);
          }
        }
        const valued = sumBacking(values);
        return { ...valued, amount: valued.amount + market.cash };
      };
      const rows: AssetRow[] = [];
      const toPrice = markets.values();
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          for (const market of toPrice) {
            if (signal.aborted) {
              enumeration = "partial";
              break;
            }
            let spot: Fraction | undefined;
            try {
              const states = await readV4SpotStates(provider, expectedManager, [market.pool], block);
              const ratio = spotRatioForRoute(market.token, manifest.settlementToken, [market.pool], states);
              spot =
                ratio && ratio.numerator > 0n && ratio.denominator > 0n
                  ? scale({ n: ratio.numerator, d: ratio.denominator }, 10n ** 18n, 1n)
                  : undefined;
            } catch (error) {
              // Missing market mark does not discard independently verified backing.
              unread.push({ vault: market.vault, error });
            }
            const getter = "contractURI";
            const image = await new Contract(market.token, [`function ${getter}() view returns(string)`], provider)
              [getter](at)
              .then(
                (uri: unknown) => images(uri),
                (error: unknown) => {
                  logger.debug("catalog.image.failed", { vault: market.vault, error });
                  return none<string>();
                },
              );
            rows.push(
              projectNative({
                image,
                address: market.token,
                name: market.name,
                symbol: market.symbol,
                creator: market.creator,
                supply: market.supply,
                totalSupply: market.totalSupply,
                backing: await backing(market, new Set()),
                spot,
                block,
                fetchedAtMs: now(),
                execution,
                deploymentId,
              }),
            );
          }
        }),
      );
      if (unread.length)
        logger.warn("catalog.fusion.partial", { factory: c.factory, count: unread.length, ...unread[0] });
      rows.sort((left, right) => left.identity.address.localeCompare(right.identity.address));
      if ((await provider.getBlock(block.number))?.hash !== block.hash) return err({ code: "BLOCK_REPLACED" });
      return ok({ ...registered(rows), execution, enumeration, fetchedAtMs: now(), checkpoint: block });
    } catch (error) {
      logger.warn("catalog.fusion.failed", { factory: manifest.contracts.factory, error });
      return err({ code: "RPC_UNAVAILABLE" });
    }
  };
}
