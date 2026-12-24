import { createIdentityReader, registeredRows } from "./registration";
import { createRegistry } from "./registry";
import type { RegistryStorage } from "./registryStore";
import { Contract, Interface, encodeBytes32String, isAddress, type AbstractProvider } from "ethers";
import { assetRowSchema, err, ok, some, none, type AssetRow, type ExecutionContext } from "@fusion/catalog-contracts";
import { NATIVE_FACTORY_ABI, NATIVE_VAULT_ABI } from "../../../packages/fusion-read/src/nativeAbi";
import { decodeExecutionRoute } from "../../../packages/fusion-read/src/executionRoutes";
import {
  BASE_POOL_MANAGER,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
  validKey,
} from "../../../packages/fusion-read/src/spot";
import type { Address, PoolKey, BlockRef } from "../../../packages/fusion-read/src/types";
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
const address = (value: unknown): Address => {
  if (typeof value !== "string" || !isAddress(value)) throw new Error("Invalid RPC address");
  return value as Address;
};
const uint = (value: unknown): bigint => {
  if (typeof value !== "bigint" || value < 0n || value >= 2n ** 256n) throw new Error("Invalid RPC quantity");
  return value;
};
const same = (a: unknown, b: string) => address(a).toLowerCase() === b.toLowerCase();
const pool = (value: {
  currency0: unknown;
  currency1: unknown;
  fee: unknown;
  tickSpacing: unknown;
  hooks: unknown;
}): PoolKey =>
  validKey({
    currency0: address(value.currency0),
    currency1: address(value.currency1),
    hooks: address(value.hooks),
    fee: Number(value.fee),
    tickSpacing: Number(value.tickSpacing),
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
    images = createImageReader({ chainId: manifest.chainId }),
    storage,
  }: NativeReaderOptions,
): FusionRead {
  const iface = new Interface(NATIVE_FACTORY_ABI),
    event = iface.getEvent("PortfolioLaunched");
  if (!event) throw new Error("PortfolioLaunched is missing from the factory ABI");
  const scan = createRegistry(provider, {
    factory: manifest.contracts.factory,
    deploymentBlock: manifest.deploymentBlock,
    topic: event.topicHash,
    decode: (log) => {
      const parsed = iface.parseLog(log);
      if (!parsed) throw new Error("Invalid factory event");
      return {
        token: address(parsed.args.token),
        vault: address(parsed.args.vault),
        creator: address(parsed.args.creator),
      };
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
        !same(implementation, c.implementation) ||
        !same(adapter, c.adapter) ||
        !same(executor, c.executor) ||
        !same(settlement, manifest.settlementToken) ||
        uint(cap) !== BigInt(manifest.maxSupply)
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
        !same(guard, c.guard) ||
        !same(custody, c.inventory) ||
        !same(manager, expectedManager) ||
        !same(executorManager, expectedManager) ||
        !same(custodyManager, expectedManager) ||
        (manifest.chainId === BASE_CHAIN_ID && !same(manager, BASE_POOL_MANAGER)) ||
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
              !same(mapped, vault) ||
              !same(ownFactory, c.factory) ||
              !same(ownToken, token) ||
              !same(owner, creator) ||
              funded !== true ||
              decimals !== 18n ||
              !same(ownExecutor, c.executor) ||
              !same(ownAdapter, c.adapter) ||
              !same(ownGuard, c.guard) ||
              !same(ownCustody, c.inventory)
            )
              throw new Error("Invalid native registration");
            return { address: token, creator, name, symbol };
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
                ownCap,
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
              if (
                registered !== true ||
                funded !== true ||
                !same(registeredVault, candidate.vault) ||
                !same(token, candidate.token) ||
                !same(ownFactory, c.factory) ||
                !same(creator, candidate.creator) ||
                !same(ownExecutor, c.executor) ||
                !same(ownAdapter, c.adapter) ||
                !same(ownGuard, c.guard) ||
                !same(ownCustody, c.inventory) ||
                uint(ownCap) !== BigInt(manifest.maxSupply) ||
                uint(inventory) + uint(supply) !== uint(ownCap) ||
                !Array.isArray(assets) ||
                assets.length > 10 ||
                !Array.isArray(pending) ||
                pending.length < 3
              )
                throw new Error("Invalid registry binding");
              const share = new Contract(candidate.token, ERC20, provider);
              const [name, symbol, decimals, totalSupply] = await Promise.all([
                share.name(at),
                share.symbol(at),
                share.decimals(at),
                share.totalSupply(at),
              ]);
              if (
                decimals !== 18n ||
                typeof name !== "string" ||
                !name.length ||
                name.length > 256 ||
                typeof symbol !== "string" ||
                !symbol.length ||
                symbol.length > 64
              )
                throw new Error("Invalid token metadata");
              const assetAddresses = assets.map(address);
              const amounts = await Promise.all(
                assetAddresses.map(async (asset) => uint(await v.collateralBalance(asset, at))),
              );
              markets.set(key, {
                ...candidate,
                name,
                symbol,
                supply: uint(supply),
                totalSupply: uint(totalSupply),
                assets: assetAddresses,
                amounts,
                cash: uint(accumulation) + uint(retirement) + uint(pending[1]) + uint(pending[2]),
                pool: pool(ownPool),
              });
            } catch {
              enumeration = "partial";
            }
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
              address(manifest.settlementToken),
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
          if (!amount || same(asset, manifest.settlementToken)) {
            values.push(amount);
            continue;
          }
          try {
            // Registry mapping also protects nested portfolios outside the bounded event window.
            const registeredVault = address(await factory.vaultOf(asset, at));
            if (candidates.has(key) || BigInt(registeredVault) !== 0n) {
              const child = markets.get(key);
              if (!child || next.has(key) || next.size > 4 || child.supply === 0n) {
                values.push(undefined);
                continue;
              }
              const nested = await backing(child, next);
              values.push(nested.valued === nested.total ? (amount * nested.amount) / child.supply : undefined);
              continue;
            }
            const route =
              manifest.executionVersion === 2
                ? decodeExecutionRoute(await vault.executionRoute(asset, at))
                : { kind: "v4" as const, pools: Array.from(await vault.route(asset, at), pool) };
            let ratio =
              route.kind === "v3"
                ? same(route.tokens[0], manifest.settlementToken) && same(route.tokens[route.tokens.length - 1], asset)
                  ? await storedV3Spot(provider, route, block)
                  : undefined
                : spotRatioForRoute(
                    address(manifest.settlementToken),
                    asset,
                    route.pools,
                    await readV4SpotStates(provider, address(expectedManager), route.pools, block),
                  );
            if (route.kind === "v4" && route.pools.length === 0 && same(expectedManager, BASE_POOL_MANAGER))
              ratio = await registeredSpot(asset);
            values.push(ratio && ratio.numerator > 0n ? (amount * ratio.denominator) / ratio.numerator : undefined);
          } catch {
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
              const states = await readV4SpotStates(provider, address(expectedManager), [market.pool], block);
              const ratio = spotRatioForRoute(market.token, address(manifest.settlementToken), [market.pool], states);
              spot =
                ratio && ratio.numerator > 0n && ratio.denominator > 0n
                  ? scale({ n: ratio.numerator, d: ratio.denominator }, 10n ** 18n, 1n)
                  : undefined;
            } catch {
              /* Missing market mark does not discard independently verified backing. */
            }
            const getter = "contractURI";
            const image = await new Contract(market.token, [`function ${getter}() view returns(string)`], provider)
              [getter](at)
              .then(
                (uri: unknown) => images(uri),
                () => none<string>(),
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
      rows.sort((left, right) => left.identity.address.localeCompare(right.identity.address));
      if ((await provider.getBlock(block.number))?.hash !== block.hash) return err({ code: "BLOCK_REPLACED" });
      return ok({ ...registered(rows), execution, enumeration, fetchedAtMs: now(), checkpoint: block });
    } catch {
      return err({ code: "RPC_UNAVAILABLE" });
    }
  };
}
