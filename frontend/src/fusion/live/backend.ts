import { err, ok } from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "../../config/constants";
import {
  hostRead,
  validHostAddress,
  validHostIdentity,
  type HostReadResult,
  type TokenSnapshotIdentity,
} from "./hostReads";
import { quoteV3BasketCandidates } from "./basketRoutes";
import { quoteV4BasketExactOutput } from "./v4BasketQuote";
import { decodeExecutionRoute, encodeExecutionRoute, parseExecutionRoute } from "./executionRoutes";
import { Contract, Interface, ZeroAddress, encodeBytes32String, type AbstractProvider, type Signer } from "ethers";
import { ADAPTER_ABI, ERC20_ABI, EXECUTOR_ABI, FACTORY_ABI, GUARD_ABI, INVENTORY_ABI, VAULT_ABI } from "./abi";
import { assessConstituent } from "./venues/constituent";
import { requireExecution } from "./deployment";
import { usdtInterface, verifyUsdtRoute } from "./usdt";
import { resolveRegisteredBacking } from "./registeredBacking";
import {
  BASE_POOL_MANAGER,
  readSpotValuation,
  readV4SpotStates,
  registeredLaunchSpot,
  spotRatioForRoute,
  storedV3Spot,
  type SpotRatio,
} from "./valuation";
import { RegistryDiscovery, type RegistryMarket } from "./discovery";
import { trackedOutcome, trackedTransaction } from "./recovery";
import type { LaunchEvidence } from "./launchReceipt";
import { reviewAction } from "./review";
import { asAddress, errorMessage, hashValue, minOutput, requireRaw, sameAddress } from "./units";
import type {
  ActionRequest,
  Address,
  ApprovalRequirement,
  Basket,
  BlockRef,
  DeploymentManifest,
  ExecutionResult,
  Hex,
  LaunchDraft,
  LiveMarket,
  LiveSnapshot,
  NativeLaunchPlan,
  PoolKey,
  PreparedAction,
  Progress,
  ReadinessIssue,
  SignerResolver,
  TokenMeta,
  UnsignedCall,
  VenueAdapter,
} from "./types";

const factoryInterface = new Interface(FACTORY_ABI);
const vaultInterface = new Interface(VAULT_ABI);
const executorInterface = new Interface(EXECUTOR_ABI);
const clone = <T>(value: T): T => structuredClone(value);
const issue = (code: string, message: string): ReadinessIssue => ({ code, message });
const tuplePool = (p: {
  currency0: string;
  currency1: string;
  fee: bigint;
  tickSpacing: bigint;
  hooks: string;
}): PoolKey => ({
  currency0: asAddress(p.currency0),
  currency1: asAddress(p.currency1),
  fee: Number(p.fee),
  tickSpacing: Number(p.tickSpacing),
  hooks: asAddress(p.hooks),
});
const positive = (value: bigint, label: string) => requireRaw(value, label);
const zeroOK = (value: bigint, label: string) => requireRaw(value, label, true);
const isLimitRequest = (
  r: ActionRequest,
): r is Extract<ActionRequest, { kind: "poolBuy" | "poolSell" | "redeemQuote" | "redeemUsdt" }> =>
  r.kind === "poolBuy" || r.kind === "poolSell" || r.kind === "redeemQuote" || r.kind === "redeemUsdt";

/** All unsigned plans are created locally, bound to a registry/deployment/account,
 * and retained by this instance. A JSON object from elsewhere is never executable.
 * All wallet writes resolve a signer bound to the expected account and chain. */
export class LiveBackend {
  readonly manifest: DeploymentManifest;
  readonly provider: AbstractProvider;
  readonly venue?: VenueAdapter;
  readonly deployments: DeploymentManifest[];
  private readonly signerResolver: SignerResolver;
  private readonly discovery: RegistryDiscovery;
  private tokens = new Map<string, Promise<TokenMeta>>();
  private plans = new Map<string, PreparedAction>();
  private executed = new Set<string>();
  private writing = false;
  private readonly approvalBlocks = new Map<Address, { number: number; hash: string }>();
  private async requireApprovalState(account: Address, block: BlockRef): Promise<void> {
    const floor = this.approvalBlocks.get(account);
    if (!floor) return;
    if (block.number < floor.number)
      throw new Error("Approval RPC is behind the confirmed receipt. Retry the review shortly.");
    const canonical = await this.provider.getBlock(floor.number);
    if (!canonical?.hash) throw new Error("Approval block is unavailable. Retry the review shortly.");
    if (canonical.hash !== floor.hash) {
      this.approvalBlocks.delete(account);
      this.plans.clear();
      throw new Error("Approval block changed. Review the allowance again.");
    }
  }

  constructor(
    manifest: DeploymentManifest,
    provider: AbstractProvider,
    resolveSigner: SignerResolver,
    venue?: VenueAdapter,
    deployments: DeploymentManifest[] = [manifest],
  ) {
    if (!SUPPORTED_CHAIN_IDS.includes(manifest.chainId))
      throw new Error("Only Base or explicit local development deployments are supported");
    if (manifest.venue !== "clanker" || (venue && venue.venue !== manifest.venue))
      throw new Error("Venue module does not match deployment");
    for (const a of Object.values(manifest.contracts)) asAddress(a);
    asAddress(manifest.settlementToken);
    if (!/^\d+$/.test(manifest.maxSupply)) throw new Error("Manifest maxSupply must be a raw decimal string");
    this.manifest = clone(manifest);
    this.provider = provider;
    this.signerResolver = resolveSigner;
    this.venue = venue;
    this.deployments = clone(deployments);
    this.discovery = new RegistryDiscovery(provider, this.manifest);
  }

  private async block(): Promise<BlockRef> {
    const network = await this.provider.getNetwork();
    if (network.chainId !== BigInt(this.manifest.chainId))
      throw new Error("RPC chain does not match deployment manifest");
    const b = await this.provider.getBlock("latest");
    if (!b?.hash) throw new Error("Latest chain block is unavailable");
    return { number: b.number, hash: b.hash, timestamp: b.timestamp };
  }
  private async unchanged(block: BlockRef): Promise<void> {
    const b = await this.provider.getBlock(block.number);
    if (!b || b.hash !== block.hash) throw new Error("Chain reorganized during this read; prepare a fresh plan");
  }
  private factory(): Contract {
    return new Contract(this.manifest.contracts.factory, FACTORY_ABI, this.provider);
  }
  private async validateDeployment(block: BlockRef): Promise<void> {
    const c = this.manifest.contracts,
      at = { blockTag: block.number },
      f = this.factory();
    const [impl, adapter, execution, quote, cap] = await Promise.all([
      f.implementation(at),
      f.launchAdapter(at),
      f.executor(at),
      f.settlementToken(at),
      f.maxSupply(at),
    ]);
    if (
      !sameAddress(impl, c.implementation) ||
      !sameAddress(adapter, c.adapter) ||
      !sameAddress(execution, c.executor) ||
      !sameAddress(quote, this.manifest.settlementToken) ||
      cap !== BigInt(this.manifest.maxSupply)
    )
      throw new Error("Factory wiring differs from reviewed manifest");
    if (this.manifest.executionVersion === 2 && (await f.executionVersion(at)) !== 2n)
      throw new Error("Deployment does not support typed execution routes");
    const implementation = new Contract(c.implementation, VAULT_ABI, this.provider);
    const adapterContract = new Contract(c.adapter, ADAPTER_ABI, this.provider);
    const executor = new Contract(c.executor, EXECUTOR_ABI, this.provider);
    const custody = new Contract(c.inventory, INVENTORY_ABI, this.provider);
    const [guard, inventory, manager1, manager2, manager3, venue] = await Promise.all([
      implementation.priceGuard(at),
      implementation.inventoryCustody(at),
      executor.manager(at),
      custody.manager(at),
      adapterContract.poolManager(at),
      adapterContract.venue(at),
    ]);
    const expectedVenue = encodeBytes32String("CLANKER_V5");
    if (
      !sameAddress(guard, c.guard) ||
      !sameAddress(inventory, c.inventory) ||
      !sameAddress(manager1, manager2) ||
      !sameAddress(manager1, manager3) ||
      venue !== expectedVenue
    )
      throw new Error("Deployment guard, inventory, manager or native venue mismatch");
    if (this.manifest.chainId === BASE_CHAIN_ID && !sameAddress(manager1, "0x498581fF718922c3f8e6A244956aF099B2652b2b"))
      throw new Error("Unexpected Base PoolManager");
  }
  async readToken(address: Address, block?: BlockRef): Promise<TokenMeta> {
    const b = block ?? (await this.block()),
      token = asAddress(address),
      key = `${b.number}:${b.hash}:${token}`;
    let found = this.tokens.get(key);
    if (!found) {
      found = (async () => {
        if ((await this.provider.getCode(token, b.number)) === "0x") throw new Error(`No ERC20 contract at ${token}`);
        const erc = new Contract(token, ERC20_ABI, this.provider),
          at = { blockTag: b.number };
        const decimals = Number(await erc.decimals(at));
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18)
          throw new Error(`Unsupported decimals for ${token}`);
        const fallback = `${token.slice(0, 6)}…${token.slice(-4)}`;
        const [symbol, name] = await Promise.all([
          erc.symbol(at).catch(() => fallback),
          erc.name(at).catch(() => fallback),
        ]);
        return { address: token, decimals, symbol: String(symbol).slice(0, 80), name: String(name).slice(0, 200) };
      })();
      if (this.tokens.size > 2000) this.tokens.clear();
      this.tokens.set(key, found);
      found.catch(() => this.tokens.delete(key));
    }
    return clone(await found);
  }
  private async market(
    vaultAddress: Address,
    block: BlockRef,
    account?: Address,
    registry?: RegistryMarket,
  ): Promise<LiveMarket> {
    const vault = asAddress(vaultAddress),
      v = new Contract(vault, VAULT_ABI, this.provider),
      f = this.factory();
    const at = { blockTag: block.number };
    if (!(await f.isVault(vault, at))) throw new Error("Market is not registered with this Fusion factory");
    const [
      tokenAddress,
      factory,
      funded,
      creator,
      assetsRaw,
      collateralRoute,
      outstanding,
      inventory,
      cap,
      creatorCredit,
      accumulationCash,
      retirementCash,
      pending,
      revenue,
      lastAcc,
      lastRet,
      buyFeeBps,
      closed,
      execution,
      adapter,
      guard,
      custody,
    ] = await Promise.all([
      v.token(at),
      v.factory(at),
      v.funded(at),
      v.creator(at),
      v.constituents(at),
      v.pool(at),
      v.outstandingSupply(at),
      v.inventory(at),
      v.maxSupply(at),
      v.creatorCredit(at),
      v.accumulationCash(at),
      v.retirementCash(at),
      v.pendingRevenue(at),
      v.revenueConfig(at),
      v.lastAccumulation(at),
      v.lastRetirement(at),
      v.buyFeeBps(at),
      v.closed(at),
      v.executor(at),
      v.launchAdapter(at),
      v.priceGuard(at),
      v.inventoryCustody(at),
    ]);
    const registered = await f.vaultOf(tokenAddress, at);
    if (
      !funded ||
      !sameAddress(factory, this.manifest.contracts.factory) ||
      !sameAddress(registered, vault) ||
      !sameAddress(execution, this.manifest.contracts.executor) ||
      !sameAddress(adapter, this.manifest.contracts.adapter) ||
      !sameAddress(guard, this.manifest.contracts.guard) ||
      !sameAddress(custody, this.manifest.contracts.inventory) ||
      cap !== BigInt(this.manifest.maxSupply) ||
      inventory + outstanding !== cap
    )
      throw new Error("Registry market wiring or supply invariant is invalid");
    if (registry && (!sameAddress(registry.token, tokenAddress) || !sameAddress(registry.creator, creator)))
      throw new Error("Market event does not match registry state");
    const assets: Address[] = Array.from(assetsRaw, (a) => asAddress(String(a)));
    const token = await this.readToken(asAddress(tokenAddress), block);
    const [assetMetadata, collateral, assetRoutes, ownRoute] = await Promise.all([
      Promise.all(assets.map((a) => this.readToken(a, block))),
      Promise.all(assets.map((a) => v.collateralBalance(a, at))),
      Promise.all(assets.map((a) => v.route(a, at))),
      v.route(tokenAddress, at),
    ]);
    const routes: Record<string, PoolKey[]> = {};
    assets.forEach((a, i) => {
      routes[a.toLowerCase()] = Array.from(assetRoutes[i], (x) => tuplePool(x as Parameters<typeof tuplePool>[0]));
    });
    routes[token.address.toLowerCase()] = Array.from(ownRoute, (x) => tuplePool(x as Parameters<typeof tuplePool>[0]));
    const executionRoutes =
      this.manifest.executionVersion === 2
        ? Object.fromEntries(
            await Promise.all(
              assets.map(async (a) => [a.toLowerCase(), decodeExecutionRoute(await v.executionRoute(a, at))]),
            ),
          )
        : undefined;
    const warnings: ReadinessIssue[] = [];
    let unclaimedRevenue: bigint | null;
    try {
      unclaimedRevenue = await v.unclaimedRevenue(at);
    } catch {
      unclaimedRevenue = null;
      warnings.push(
        issue(
          "REVENUE_UNAVAILABLE",
          "Native unclaimed revenue could not be read; issuance must be revalidated before signing.",
        ),
      );
    }
    // Metadata is optional presentation data, read only after registry verification.
    // Re-read at every snapshot so native metadata updates invalidate image caches.
    const getter = "contractURI";
    const metadataURI = await new Contract(token.address, [`function ${getter}() view returns(string)`], this.provider)
      [getter](at)
      .catch(() => undefined);
    const userShares = account
      ? await new Contract(token.address, ERC20_ABI, this.provider).balanceOf(account, at)
      : undefined;
    return {
      venue: this.manifest.venue,
      factory: this.manifest.contracts.factory,
      vault,
      token,
      creator: asAddress(creator),
      launchBlock: registry?.launchBlock ?? 0,
      launchedAt: registry?.launchedAt,
      launchTimestamp: registry?.launchedAt,
      metadataURI,
      assets: assetMetadata,
      collateral: Array.from(collateral, (x) => BigInt(String(x))),
      routes,
      executionRoutes,
      pool: tuplePool(collateralRoute),
      maxSupply: cap,
      outstanding,
      inventory,
      creatorCredit,
      accumulationCash,
      retirementCash,
      pending: { creator: pending[0], accumulation: pending[1], retirement: pending[2] },
      unclaimedRevenue,
      revenue: {
        denominator: Number(revenue.denominator),
        accumulation: Number(revenue.accumulation),
        retirement: Number(revenue.retirement),
        minStrategyQuote: revenue.minStrategyQuote,
      },
      lastAccumulation: Number(lastAcc),
      lastRetirement: Number(lastRet),
      buyFeeBps: Number(buyFeeBps),
      closed,
      userShares,
      warnings,
    };
  }
  /** Quote registered native vault issuance at the same verified block as the row action. */
  /** Existing strategy vaults must collect venue revenue before issuing against their backing. */
  async nativeIssuanceSettlement(token: Address, block: BlockRef): Promise<UnsignedCall | undefined> {
    const address = asAddress(await this.factory().vaultOf(token, { blockTag: block.number }));
    if (sameAddress(address, ZeroAddress)) return;
    await this.validateDeployment(block);
    const market = await this.market(address, block);
    if (market.closed || market.outstanding === 0n || market.inventory === 0n)
      throw new Error("This portfolio has no shares available for issuance.");
    await this.validateRoutes(market, block);
    if (market.revenue.accumulation === 0 && market.revenue.retirement === 0) return;
    if (market.unclaimedRevenue === null)
      throw new Error("Portfolio revenue could not be read. Refresh before buying.");
    await this.unchanged(block);
    if (market.unclaimedRevenue > 0n)
      return { to: address, data: new Interface(VAULT_ABI).encodeFunctionData("claimRevenue") as Hex, value: 0n };
  }

  async quoteNativeDeposit(token: Address, budget: bigint, block: BlockRef) {
    const at = { blockTag: block.number };
    const address = asAddress(await this.factory().vaultOf(token, at));
    if (sameAddress(address, ZeroAddress)) return undefined;
    await this.validateDeployment(block);
    const market = await this.market(address, block);
    if (market.closed || market.outstanding === 0n || market.inventory === 0n)
      throw new Error("This portfolio has no shares available for issuance.");
    await this.validateRoutes(market, block);
    const quote = this.manifest.settlementToken;
    const routes = market.assets.map(
      (asset) =>
        market.executionRoutes?.[asset.address.toLowerCase()] ?? {
          kind: "v4" as const,
          pools: market.routes[asset.address.toLowerCase()],
        },
    );
    let value = market.accumulationCash + market.retirementCash;
    for (let i = 0; i < market.assets.length; i++) {
      const asset = market.assets[i].address,
        route = routes[i];
      const ratio = sameAddress(asset, quote)
        ? { numerator: 1n, denominator: 1n }
        : route.kind === "v3"
          ? await storedV3Spot(this.provider, route, block)
          : spotRatioForRoute(
              quote,
              asset,
              route.pools,
              await readV4SpotStates(this.provider, BASE_POOL_MANAGER, route.pools, block),
            );
      if (!ratio || ratio.numerator <= 0n) throw new Error("Portfolio backing cannot be valued at this block.");
      value += (market.collateral[i] * ratio.denominator + ratio.numerator - 1n) / ratio.numerator;
    }
    if (value <= 0n) throw new Error("Portfolio backing cannot be valued at this block.");
    let shares = (budget * market.outstanding) / value;
    if (shares > market.inventory) shares = market.inventory;
    const vault = new Contract(address, VAULT_ABI, this.provider);
    for (let attempt = 0; attempt < 8; attempt++) {
      if (shares <= 0n) throw new Error("Deposit is too small.");
      const [amounts, cash] = await Promise.all([
        vault.previewDeposit(shares, at),
        vault.previewStrategyCash(shares, true, at),
      ]);
      let cost: bigint = cash[0] + cash[1];
      for (let i = 0; i < market.assets.length; i++) {
        const asset = market.assets[i].address,
          amount: bigint = amounts[i],
          route = routes[i];
        if (amount === 0n) continue;
        if (sameAddress(asset, quote)) cost += amount;
        else if (route.kind === "v4")
          cost += await quoteV4BasketExactOutput(this.provider, quote, asset, route.pools, amount, block);
        else {
          const result = await quoteV3BasketCandidates(
            this.provider,
            { candidates: [{ route, pools: [], spotRatio: { numerator: 1n, denominator: 1n } }], issues: [] },
            amount,
            block,
          );
          if (result.status !== "available") throw new Error("Portfolio deposit cannot be quoted for this amount.");
          cost += result.amountIn;
        }
      }
      if (cost <= budget) {
        await this.unchanged(block);
        return { vault: address, shares, decimals: market.token.decimals };
      }
      const next = (shares * budget) / cost;
      shares = next < shares ? next : shares - 1n;
    }
    throw new Error("Portfolio deposit cannot fit the signed USDC budget.");
  }
  async loadMarket(vault: Address, account?: Address): Promise<LiveMarket> {
    const block = await this.block();
    await this.validateDeployment(block);
    const market = await this.market(vault, block, account ? asAddress(account) : undefined);
    await this.unchanged(block);
    return market;
  }
  /** Wallet and deployment context only: never enumerates the registry. */
  async loadShell(account?: Address, signal?: AbortSignal, supplied?: BlockRef): Promise<HostReadResult<LiveSnapshot>> {
    if (account !== undefined && !validHostAddress(account))
      return err({ code: "INVALID_IDENTITY", message: "Invalid wallet address." });
    return hostRead(signal, async () => {
      const block = supplied ?? (await this.block());
      signal?.throwIfAborted();
      if ((await this.provider.getNetwork()).chainId !== BigInt(this.manifest.chainId)) throw new Error("Wrong chain");
      await this.validateDeployment(block);
      const quote = await this.readToken(this.manifest.settlementToken, block);
      const [quoteBalance, nativeBalance] = account
        ? await Promise.all([
            new Contract(quote.address, ERC20_ABI, this.provider).balanceOf(account, {
              blockTag: block.number,
            }) as Promise<bigint>,
            this.provider.getBalance(account, block.number),
          ])
        : [undefined, undefined];
      await this.unchanged(block);
      return ok({
        venue: this.manifest.venue,
        chainId: this.manifest.chainId,
        factory: this.manifest.contracts.factory,
        block,
        quote,
        markets: [],
        account,
        quoteBalance,
        nativeBalance,
        warnings: [],
      });
    });
  }
  /** Resolves one token through the factory; table metadata never authorizes actions. */
  async loadTokenSnapshot(
    identity: TokenSnapshotIdentity,
    account?: Address,
    signal?: AbortSignal,
  ): Promise<HostReadResult<LiveSnapshot>> {
    if (!validHostIdentity(identity, this.manifest.chainId))
      return err({ code: "INVALID_IDENTITY", message: "Token identity does not match this deployment." });
    return hostRead(signal, async () => {
      const shell = await this.loadShell(account, signal);
      if (shell.kind === "error") return shell;
      signal?.throwIfAborted();
      const { block, quote } = shell.value;
      const vault = asAddress(await this.factory().vaultOf(identity.address, { blockTag: block.number }));
      if (sameAddress(vault, ZeroAddress)) {
        await this.unchanged(block);
        return err({ code: "NOT_FOUND", message: "Token is not registered with this factory." });
      }
      const market = await this.market(vault, block, account);
      if (!sameAddress(market.token.address, identity.address)) throw new Error("Token binding mismatch");
      await this.valueTokenDetail(market, quote, block, signal);
      await this.unchanged(block);
      return ok({ ...shell.value, markets: [market] });
    });
  }
  /** Read only the selected basket's bounded dependency graph, never registry history. */
  private async valueTokenDetail(
    root: LiveMarket,
    quote: TokenMeta,
    block: BlockRef,
    signal?: AbortSignal,
  ): Promise<void> {
    const owners = this.deployments.map((manifest) =>
      sameAddress(manifest.contracts.factory, this.manifest.contracts.factory)
        ? this
        : new LiveBackend(manifest, this.provider, this.signerResolver, undefined, this.deployments),
    );
    const markets = new Map<string, { market: LiveMarket; owner: LiveBackend }>([
      [root.token.address.toLowerCase(), { market: root, owner: this }],
    ]);
    const registered = new Set<string>([root.token.address.toLowerCase()]);
    const checked = new Set<string>();
    const visit = async (market: LiveMarket, depth: number): Promise<void> => {
      for (const asset of market.assets) {
        signal?.throwIfAborted();
        const key = asset.address.toLowerCase();
        if (sameAddress(asset.address, quote.address) || checked.has(key)) continue;
        checked.add(key);
        // A bounded read never substitutes a secondary-market mark for unresolved backing.
        if (checked.size > 64) {
          registered.add(key);
          continue;
        }
        for (const owner of owners) {
          try {
            const vault = asAddress(await owner.factory().vaultOf(asset.address, { blockTag: block.number }));
            if (sameAddress(vault, ZeroAddress)) continue;
            registered.add(key);
            if (depth >= 4 || markets.has(key)) break;
            await owner.validateDeployment(block);
            const child = await owner.market(vault, block);
            if (
              !sameAddress(child.token.address, asset.address) ||
              !sameAddress(owner.manifest.settlementToken, quote.address)
            )
              throw new Error("Backing identity mismatch");
            markets.set(key, { market: child, owner });
            await visit(child, depth + 1);
          } catch {
            registered.add(key);
            root.warnings.push(
              issue("BACKING_READ_FAILED", "A constituent could not be verified; backing may be incomplete."),
            );
          }
          break;
        }
      }
    };
    await visit(root, 0);
    for (const { market, owner } of markets.values()) {
      signal?.throwIfAborted();
      const registeredSpot = async (token: Address) => {
        const { legacyPool, pricingPool } = await assessConstituent(
          this.provider,
          owner.manifest,
          token,
          block,
          [],
          this.deployments,
        );
        const states = await readV4SpotStates(
          this.provider,
          BASE_POOL_MANAGER,
          pricingPool ? [pricingPool] : [],
          block,
        );
        return registeredLaunchSpot(this.provider, quote.address, token, block, legacyPool, pricingPool, states);
      };
      try {
        market.valuation = await readSpotValuation(
          this.provider,
          owner.manifest,
          quote,
          market,
          block,
          registered,
          registeredSpot,
        );
      } catch {
        market.warnings.push(issue("VALUATION_UNAVAILABLE", "Spot valuation is unavailable at this block."));
      }
    }
    resolveRegisteredBacking(
      [...markets.values()].map((value) => value.market),
      block,
      quote.address,
      registered,
    );
  }
  async load(account?: Address, signal?: AbortSignal, supplied?: BlockRef): Promise<LiveSnapshot> {
    signal?.throwIfAborted();
    const block = supplied ?? (await this.block());
    if (supplied && (await this.provider.getNetwork()).chainId !== BigInt(this.manifest.chainId))
      throw new Error("RPC chain does not match deployment");
    signal?.throwIfAborted();
    await this.validateDeployment(block);
    signal?.throwIfAborted();
    const who = account ? asAddress(account) : undefined;
    const [quote, candidates] = await Promise.all([
      this.readToken(this.manifest.settlementToken, block),
      this.discovery.load(block),
    ]);
    const markets: LiveMarket[] = [],
      warnings: ReadinessIssue[] = [];
    const registryTokens = new Set(candidates.map((record) => record.token.toLowerCase()));
    const registeredPrices = new Map<Address, Promise<SpotRatio | undefined>>();
    const registeredSpot = (token: Address) => {
      let mark = registeredPrices.get(token);
      if (!mark) {
        mark = (async () => {
          const { legacyPool, pricingPool } = await assessConstituent(
            this.provider,
            this.manifest,
            token,
            block,
            [],
            this.deployments,
          );
          const states = await readV4SpotStates(
            this.provider,
            BASE_POOL_MANAGER,
            pricingPool ? [pricingPool] : [],
            block,
          );
          return registeredLaunchSpot(this.provider, quote.address, token, block, legacyPool, pricingPool, states);
        })();
        registeredPrices.set(token, mark);
      }
      return mark;
    };
    const manager = this.manifest.native.poolManager ?? this.manifest.native.manager;
    const priceFallback = manager && sameAddress(manager, BASE_POOL_MANAGER) ? registeredSpot : undefined;
    // Bound concurrency so registry growth cannot start unbounded RPC calls.
    for (let i = 0; i < candidates.length; i += 4) {
      signal?.throwIfAborted();
      const results = await Promise.allSettled(
        candidates.slice(i, i + 4).map(async (record) => {
          const market = await this.market(record.vault, block, who, record);
          try {
            market.valuation = await readSpotValuation(
              this.provider,
              this.manifest,
              quote,
              market,
              block,
              registryTokens,
              priceFallback,
            );
          } catch {
            market.warnings.push(issue("VALUATION_UNAVAILABLE", "Spot valuation is unavailable at this block."));
          }
          return market;
        }),
      );
      results.forEach((r, j) => {
        if (r.status === "fulfilled") markets.push(r.value);
        else warnings.push(issue("MARKET_READ_FAILED", `${candidates[i + j].vault}: ${errorMessage(r.reason)}`));
      });
    }
    signal?.throwIfAborted();
    resolveRegisteredBacking(markets, block, quote.address, registryTokens);
    let quoteBalance: bigint | undefined, nativeBalance: bigint | undefined;
    if (who)
      [quoteBalance, nativeBalance] = await Promise.all([
        new Contract(quote.address, ERC20_ABI, this.provider).balanceOf(who, { blockTag: block.number }),
        this.provider.getBalance(who, block.number),
      ]);
    await this.unchanged(block);
    return {
      venue: this.manifest.venue,
      chainId: this.manifest.chainId,
      factory: this.manifest.contracts.factory,
      block,
      quote,
      markets,
      registeredTokens: candidates.map((c) => c.token),
      account: who,
      quoteBalance,
      nativeBalance,
      warnings,
    };
  }

  private async requirements(
    items: Array<{ token: Address; spender: Address; amount: bigint }>,
    account: Address,
    block: BlockRef,
  ): Promise<ApprovalRequirement[]> {
    const aggregate = new Map<string, { token: Address; spender: Address; amount: bigint }>();
    for (const item of items) {
      zeroOK(item.amount, "approval amount");
      if (item.amount === 0n) continue;
      const key = `${item.token.toLowerCase()}:${item.spender.toLowerCase()}`,
        prior = aggregate.get(key);
      aggregate.set(key, { ...item, amount: (prior?.amount ?? 0n) + item.amount });
    }
    return Promise.all(
      [...aggregate.values()].map(async (item) => {
        const token = await this.readToken(item.token, block),
          erc = new Contract(token.address, ERC20_ABI, this.provider);
        const [balance, allowance] = await Promise.all([
          erc.balanceOf(account, { blockTag: block.number }),
          erc.allowance(account, item.spender, { blockTag: block.number }),
        ]);
        return { token, spender: asAddress(item.spender), amount: item.amount, balance, allowance };
      }),
    );
  }
  private retain(plan: PreparedAction): PreparedAction {
    const { id: _, ...body } = plan;
    plan.id = hashValue(body);
    if (this.plans.size > 200) this.plans.clear();
    this.plans.set(plan.id, clone(plan));
    return clone(plan);
  }
  private async simulate(plan: PreparedAction, block: BlockRef): Promise<void> {
    const out = await this.provider.call({ ...plan.transaction, from: plan.binding.account, blockTag: block.number });
    if (plan.kind === "create") {
      const fn = plan.draft?.basket.executionRoutes
        ? "createVaultWithRoutes"
        : plan.draft?.mode === "withQuote"
          ? "createVaultWithQuote"
          : "createVaultInKind";
      const [vault] = factoryInterface.decodeFunctionResult(fn, out);
      if (!plan.nativePlan || !sameAddress(vault, plan.nativePlan.predictedVault))
        throw new Error("Creation simulation returned an unexpected vault");
    } else if (plan.kind === "poolBuy" || plan.kind === "poolSell") {
      const [amount] = executorInterface.decodeFunctionResult("exactInput", out);
      if (plan.kind === "poolBuy") plan.preview.expectedShares = amount;
      else plan.preview.expectedQuote = amount;
    } else if (plan.kind === "depositQuote" || plan.kind === "redeemQuote") {
      const [amount] = vaultInterface.decodeFunctionResult(plan.kind, out);
      plan.preview.expectedQuote = amount;
    } else if (plan.kind === "depositUsdt" || plan.kind === "redeemUsdt") {
      const [amount] = usdtInterface.decodeFunctionResult(plan.kind, out);
      plan.preview.expectedUsdt = amount;
    } else if (plan.kind === "retire") {
      const [amount] = vaultInterface.decodeFunctionResult("executeRetirement", out);
      plan.preview.expectedShares = amount;
    } else if (plan.kind === "accumulate") {
      const [amount] = vaultInterface.decodeFunctionResult("executeAccumulation", out);
      plan.preview.expectedQuote = amount;
    }
  }
  private async readiness(plan: PreparedAction, block: BlockRef): Promise<void> {
    for (const a of plan.approvals)
      if (a.balance < a.amount)
        plan.blockers.push(issue("BALANCE", `Insufficient ${a.token.symbol} balance for the reviewed maximum input`));
    if ((await this.provider.getBalance(plan.binding.account, block.number)) < plan.transaction.value)
      plan.blockers.push(issue("NATIVE_BALANCE", "Insufficient ETH for native transaction value; gas is additional"));
    if (plan.blockers.length) {
      plan.simulation = "blocked";
      return;
    }
    if (plan.approvals.some((a) => a.allowance < a.amount)) {
      plan.simulation = "needs-approval";
      plan.warnings.push(
        issue(
          "APPROVAL_REQUIRED",
          "Only approval can proceed. Prepare a fresh quote after approval before reviewing the funded action.",
        ),
      );
      return;
    }
    try {
      await this.simulate(plan, block);
      plan.simulation = "passed";
    } catch (error) {
      plan.simulation = "blocked";
      plan.blockers.push(issue("SIMULATION_FAILED", errorMessage(error)));
    }
  }
  async prepareAction(
    account: Address,
    request: ActionRequest,
    options: { ttlSeconds?: number } = {},
  ): Promise<PreparedAction> {
    return this.prepare(account, request, options, false);
  }
  private async prepare(
    account: Address,
    request: ActionRequest,
    options: { ttlSeconds?: number },
    quoteOnly: boolean,
  ): Promise<PreparedAction> {
    const who = asAddress(account);
    if (who === ZeroAddress) throw new Error("Connect a wallet before preparing an action");
    const r = clone(request),
      block = await this.block();
    await this.validateDeployment(block);
    await this.requireApprovalState(who, block);
    const m = await this.market(r.vault, block, who),
      v = new Contract(m.vault, VAULT_ABI, this.provider),
      at = { blockTag: block.number };
    const ttl = options.ttlSeconds ?? 300;
    if (!Number.isSafeInteger(ttl) || ttl < 30 || ttl > 1800)
      throw new Error("Plan lifetime must be 30 to 1800 seconds");
    const expiry = block.timestamp + ttl,
      deadline = BigInt(expiry),
      quote = this.manifest.settlementToken;
    const requirements: Array<{ token: Address; spender: Address; amount: bigint }> = [];
    const plan: PreparedAction = {
      id: "",
      kind: r.kind,
      binding: {
        account: who,
        chainId: this.manifest.chainId,
        factory: this.manifest.contracts.factory,
        block,
        expiresAt: expiry,
        requestHash: hashValue(r),
      },
      request: r,
      transaction: { to: m.vault, data: "0x", value: 0n },
      approvals: [],
      preview: {},
      simulation: "blocked",
      blockers: [],
      warnings: [],
      quoteOnly,
    };
    const setCall = (name: string, args: unknown[]) => {
      plan.transaction.data = vaultInterface.encodeFunctionData(name, args) as Hex;
    };
    const add = (token: Address, spender: Address, amount: bigint) => requirements.push({ token, spender, amount });
    switch (r.kind) {
      case "depositInKind": {
        positive(r.shares, "shares");
        const [amounts, cash] = await Promise.all([
          v.previewDeposit(r.shares, at),
          v.previewStrategyCash(r.shares, true, at),
        ]);
        const collateral = Array.from(amounts, (a) => BigInt(String(a))),
          strategy = BigInt(cash[0]) + BigInt(cash[1]);
        r.caps = r.caps ?? collateral;
        r.maxStrategyQuote = r.maxStrategyQuote ?? strategy;
        if (
          r.caps.length !== collateral.length ||
          r.caps.some((x, i) => zeroOK(x, "collateral cap") < collateral[i]) ||
          zeroOK(r.maxStrategyQuote, "strategy cap") < strategy
        )
          throw new Error("Contribution caps are below the current onchain preview");
        r.caps.forEach((x, i) => add(m.assets[i].address, m.vault, x));
        add(quote, m.vault, r.maxStrategyQuote);
        setCall("depositInKind", [r.shares, r.caps, r.maxStrategyQuote, deadline]);
        plan.preview = { collateral, strategyQuote: strategy, expectedShares: r.shares };
        break;
      }
      case "redeemInKind": {
        positive(r.shares, "shares");
        const [amounts, cash] = await Promise.all([
          v.previewRedeem(r.shares, at),
          v.previewStrategyCash(r.shares, false, at),
        ]);
        const collateral = Array.from(amounts, (a) => BigInt(String(a))),
          strategy = BigInt(cash[0]) + BigInt(cash[1]);
        r.minima = r.minima ?? collateral;
        r.minQuote =
          r.minQuote ??
          strategy + collateral.reduce((sum, x, i) => sum + (sameAddress(m.assets[i].address, quote) ? x : 0n), 0n);
        if (r.minima.length !== collateral.length) throw new Error("Collateral minimum length mismatch");
        r.minima.forEach((x) => zeroOK(x, "minimum"));
        zeroOK(r.minQuote, "minimum quote");
        add(m.token.address, m.vault, r.shares);
        setCall("redeemInKind", [r.shares, r.minima, r.minQuote, deadline]);
        plan.preview = { collateral, strategyQuote: strategy };
        break;
      }
      case "depositQuote": {
        positive(r.shares, "shares");
        positive(r.maxQuote, "maximum quote");
        await v.previewDeposit(r.shares, at);
        await this.validateRoutes(m, block);
        add(quote, m.vault, r.maxQuote);
        setCall("depositQuote", [r.shares, r.maxQuote, deadline]);
        plan.preview.expectedShares = r.shares;
        break;
      }
      case "redeemQuote": {
        positive(r.shares, "shares");
        positive(r.minQuote, "minimum quote");
        await this.validateRoutes(m, block);
        add(m.token.address, m.vault, r.shares);
        setCall("redeemQuote", [r.shares, r.minQuote, deadline]);
        break;
      }
      case "depositUsdt":
      case "redeemUsdt": {
        positive(r.shares, "shares");
        const { router, usdt } = await verifyUsdtRoute(this.provider, this.manifest, block.number);
        await this.validateRoutes(m, block);
        let args;
        if (r.kind === "depositUsdt") {
          positive(r.quoteBudget, "USDC budget");
          positive(r.maxUsdt, "maximum USDT input");
          await v.previewDeposit(r.shares, at);
          add(usdt, router, r.maxUsdt);
          args = [m.vault, r.shares, r.quoteBudget, r.maxUsdt, deadline];
          plan.preview.expectedShares = r.shares;
        } else {
          positive(r.minUsdt, "minimum USDT output");
          await v.previewRedeem(r.shares, at);
          add(m.token.address, router, r.shares);
          args = [m.vault, r.shares, r.minUsdt, deadline];
        }
        plan.transaction = { to: router, data: usdtInterface.encodeFunctionData(r.kind, args) as Hex, value: 0n };
        break;
      }
      case "poolBuy":
      case "poolSell": {
        positive(r.amountIn, "input amount");
        if (quoteOnly) zeroOK(r.minOut, "minimum output");
        else positive(r.minOut, "minimum output");
        const input = r.kind === "poolBuy" ? quote : m.token.address,
          output = r.kind === "poolBuy" ? m.token.address : quote;
        const path = [m.pool];
        await new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider).validateRoute(
          path,
          input,
          output,
          at,
        );
        add(input, this.manifest.contracts.executor, r.amountIn);
        plan.transaction = {
          to: this.manifest.contracts.executor,
          data: executorInterface.encodeFunctionData("exactInput", [
            path,
            input,
            output,
            r.amountIn,
            r.minOut,
            who,
            deadline,
          ]) as Hex,
          value: 0n,
        };
        break;
      }
      case "claimRevenue":
        setCall("claimRevenue", []);
        break;
      case "forwardRevenue":
        setCall("forwardTaxRevenue", []);
        break;
      case "forwardNativeRevenue":
        setCall("forwardNativeTaxRevenue", []);
        break;
      case "accumulate": {
        positive(r.scaleWad, "accumulation scale");
        if (m.revenue.accumulation === 0) throw new Error("Accumulation is not enabled for this portfolio");
        if (block.timestamp < m.lastAccumulation + 1800)
          throw new Error(
            `Accumulation cooldown has ${m.lastAccumulation + 1800 - block.timestamp} seconds remaining; prepare again after it ends`,
          );
        await this.validateRoutes(m, block);
        const guard = new Contract(this.manifest.contracts.guard, GUARD_ABI, this.provider);
        for (const asset of m.assets)
          if (!sameAddress(asset.address, quote)) await guard.bounds(asset.address, quote, at);
        setCall("executeAccumulation", [r.scaleWad]);
        break;
      }
      case "retire": {
        positive(r.budget, "retirement budget");
        if (m.revenue.retirement === 0) throw new Error("Retirement is not enabled for this portfolio");
        if (block.timestamp < m.lastRetirement + 1800)
          throw new Error(
            `Retirement cooldown has ${m.lastRetirement + 1800 - block.timestamp} seconds remaining; prepare again after it ends`,
          );
        if (r.budget < m.revenue.minStrategyQuote)
          throw new Error("Retirement budget is below the portfolio's minimum strategy amount");
        const [high, maxIn] = await new Contract(this.manifest.contracts.guard, GUARD_ABI, this.provider).bounds(
          m.token.address,
          quote,
          at,
        );
        plan.preview.highPriceE36 = high;
        plan.preview.maxQuoteInput = maxIn;
        setCall("executeRetirement", [r.budget]);
        break;
      }
      case "claimRewards": {
        if (!this.venue?.rewardClaim) throw new Error("Holder reward claims are not configured for this venue");
        plan.transaction = await this.venue.rewardClaim(
          { provider: this.provider, manifest: this.manifest, account: who, block, deployments: this.deployments },
          m.token.address,
        );
        break;
      }
    }
    plan.binding.requestHash = hashValue(r);
    plan.approvals = await this.requirements(requirements, who, block);
    await this.readiness(plan, block);
    await this.unchanged(block);
    return this.retain(plan);
  }
  private async validateRoutes(m: LiveMarket, block: BlockRef): Promise<void> {
    const executor = new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider);
    for (const asset of m.assets) {
      if (sameAddress(asset.address, this.manifest.settlementToken)) continue;
      const typed = m.executionRoutes?.[asset.address.toLowerCase()];
      if (typed) {
        await executor.validateTypedRoute(encodeExecutionRoute(typed), this.manifest.settlementToken, asset.address, {
          blockTag: block.number,
        });
        continue;
      }
      const route = m.routes[asset.address.toLowerCase()];
      if (!route?.length) throw new Error(`${asset.symbol} is in-kind only: no committed swap route`);
      await executor.validateRoute(route, this.manifest.settlementToken, asset.address, { blockTag: block.number });
    }
  }
  /** Probe output through the actual executable contract. Approvals are never
   * bypassed with fabricated balances or state overrides. minOut=0 is pool read-only. */
  async quoteAction(account: Address, request: ActionRequest, slippageBps = 100): Promise<PreparedAction> {
    if (!isLimitRequest(request)) return this.prepareAction(account, request);
    const probe = clone(request);
    if (probe.kind === "redeemUsdt") {
      zeroOK(probe.minUsdt, "minimum USDT output");
      probe.minUsdt = 1n;
    } else if (probe.kind === "redeemQuote") probe.minQuote = 1n;
    else probe.minOut = 0n;
    const provisional = await this.prepare(account, probe, {}, true);
    if (provisional.simulation !== "passed") return provisional;
    const { expectedShares, expectedUsdt, expectedQuote } = provisional.preview;
    const output =
      request.kind === "poolBuy" ? expectedShares : request.kind === "redeemUsdt" ? expectedUsdt : expectedQuote;
    if (output === undefined) throw new Error("Executable simulation did not return a quote");
    const final = clone(request),
      minimum = minOutput(output, slippageBps);
    if (final.kind === "redeemUsdt") {
      if (minimum > final.minUsdt) final.minUsdt = minimum;
    } else if (final.kind === "redeemQuote") final.minQuote = minimum;
    else final.minOut = minimum;
    return this.prepareAction(account, final);
  }
  async prepareLaunch(account: Address, draft: LaunchDraft): Promise<PreparedAction> {
    if (this.manifest.venue !== "clanker")
      throw Object.assign(new Error("Native Fusion launches support Clanker only."), {
        code: "UNSUPPORTED_LAUNCH_VENUE",
      });
    if (!this.venue) throw new Error("Native launch preparation is not configured");
    const who = asAddress(account),
      requested = clone(draft),
      current = await this.block();
    await this.validateDeployment(current);
    if (who === ZeroAddress) throw new Error("Connect a wallet before preparing a launch");
    const native = await this.venue.prepareLaunch(
      { provider: this.provider, manifest: this.manifest, account: who, block: current, deployments: this.deployments },
      requested,
    );
    const block = native.block,
      configuration = native.launchConfig;
    await this.requireApprovalState(who, block);
    if (
      native.venue !== this.manifest.venue ||
      native.chainId !== this.manifest.chainId ||
      !sameAddress(native.factory, this.manifest.contracts.factory) ||
      !sameAddress(native.creator, who)
    )
      throw new Error("Native preparation belongs to a different creator, chain or deployment");
    const nativeBlock = await this.provider.getBlock(block.number);
    if (!nativeBlock || nativeBlock.hash !== block.hash || nativeBlock.timestamp !== block.timestamp)
      throw new Error("Native preparation references an invalid or reorganized block");
    await this.validateDeployment(block);
    if (
      configuration.name !== draft.name ||
      configuration.symbol !== draft.symbol ||
      configuration.metadataURI !== draft.metadataURI ||
      configuration.seedShares !== draft.seedShares ||
      configuration.minCreatorShares !== draft.minCreatorShares ||
      configuration.quoteBudget !== draft.quoteBudget ||
      configuration.maxSupply !== BigInt(this.manifest.maxSupply) ||
      (draft.salt && configuration.salt !== draft.salt) ||
      (draft.deadline !== undefined && configuration.deadline !== draft.deadline)
    )
      throw new Error("Native launch preparation changed the requested economic or identity fields");
    positive(configuration.seedShares, "seed shares");
    positive(configuration.minCreatorShares, "minimum creator shares");
    zeroOK(configuration.quoteBudget, "launch quote budget");
    if (
      configuration.seedShares > configuration.maxSupply ||
      configuration.minCreatorShares >= configuration.seedShares
    )
      throw new Error("Invalid initial share allocation");
    if (configuration.deadline > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsupported deadline");
    const expiresAt = Math.min(Number(configuration.deadline), block.timestamp + 1800);
    if (expiresAt <= (await this.block()).timestamp) throw new Error("Native launch plan expired during preparation");
    const predicted = await this.factory().predictVault(who, configuration.salt, { blockTag: block.number });
    if (!sameAddress(predicted, native.predictedVault))
      throw new Error("Native plan has an incorrect Fusion vault prediction");
    if (
      (await this.provider.getCode(predicted, block.number)) !== "0x" ||
      (await this.provider.getCode(native.predictedToken, block.number)) !== "0x"
    )
      throw new Error("Predicted launch addresses already contain code");
    const basket = this.validateBasket(requested.basket);
    if (
      !Number.isInteger(draft.revenue.denominator) ||
      draft.revenue.denominator <= 0 ||
      draft.revenue.denominator > 10000 ||
      !Number.isInteger(draft.revenue.accumulation) ||
      !Number.isInteger(draft.revenue.retirement) ||
      draft.revenue.accumulation < 0 ||
      draft.revenue.retirement < 0 ||
      draft.revenue.accumulation + draft.revenue.retirement > draft.revenue.denominator
    )
      throw new Error("Invalid net vault revenue weights");
    zeroOK(draft.revenue.minStrategyQuote, "minimum strategy quote");
    if ((draft.revenue.accumulation + draft.revenue.retirement === 0) !== (draft.revenue.minStrategyQuote === 0n))
      throw new Error("Strategy threshold must be positive exactly when a strategy is enabled");
    const items: Array<{ token: Address; spender: Address; amount: bigint }> = [],
      executor = new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider);
    if (basket.executionRoutes && (this.manifest.executionVersion !== 2 || draft.mode !== "withQuote"))
      throw new Error("Typed routes require a version 2 quote-funded deployment");
    for (let i = 0; i < basket.assets.length; i++) {
      const asset = basket.assets[i];
      if (sameAddress(asset, native.predictedToken)) throw new Error("A portfolio cannot contain its own share token");
      try {
        const eligibility = await assessConstituent(
          this.provider,
          this.manifest,
          asset,
          block,
          basket.routes[i],
          this.deployments,
        );
        if (!basket.executionRoutes && !eligibility.route && (draft.mode === "withQuote" || basket.routes[i].length)) {
          throw new Error(
            `${eligibility.routeReason}. Use in-kind funding with an empty route or supply an active settlement route.`,
          );
        }
      } catch (error) {
        throw new Error(`Constituent ${asset}: ${errorMessage(error)}`);
      }
      if (basket.executionRoutes)
        await executor.validateTypedRoute(
          encodeExecutionRoute(basket.executionRoutes[i]),
          this.manifest.settlementToken,
          asset,
          { blockTag: block.number },
        );
      if (draft.mode === "inKind")
        items.push({ token: asset, spender: this.manifest.contracts.factory, amount: basket.amounts[i] });
    }
    let method: string, args: unknown[];
    if (draft.mode === "inKind") {
      items.push({
        token: this.manifest.settlementToken,
        spender: this.manifest.contracts.factory,
        amount: configuration.quoteBudget,
      });
      method = "createVaultInKind";
      args = [basket, configuration, draft.revenue];
    } else if (draft.mode === "withQuote") {
      if (draft.maxQuote === undefined || positive(draft.maxQuote, "maximum quote") < configuration.quoteBudget)
        throw new Error("Maximum quote must cover launch inventory funding plus basket acquisition");
      items.push({
        token: this.manifest.settlementToken,
        spender: this.manifest.contracts.factory,
        amount: draft.maxQuote,
      });
      method = basket.executionRoutes ? "createVaultWithRoutes" : "createVaultWithQuote";
      args = [
        basket.executionRoutes
          ? { assets: basket.assets, amounts: basket.amounts, routes: basket.executionRoutes.map(encodeExecutionRoute) }
          : basket,
        configuration,
        draft.revenue,
        draft.maxQuote,
      ];
    } else throw new Error("Unsupported creation mode");
    zeroOK(native.nativeValue, "native launch fee");
    const plan: PreparedAction = {
      id: "",
      kind: "create",
      binding: {
        account: who,
        chainId: this.manifest.chainId,
        factory: this.manifest.contracts.factory,
        block,
        expiresAt,
        requestHash: hashValue(requested),
      },
      transaction: {
        to: this.manifest.contracts.factory,
        data: factoryInterface.encodeFunctionData(method, args) as Hex,
        value: native.nativeValue,
      },
      approvals: await this.requirements(items, who, block),
      preview: { expectedShares: configuration.minCreatorShares },
      simulation: "blocked",
      blockers: clone(native.blockers),
      warnings: clone(native.warnings),
      nativePlan: clone(native),
      draft: requested,
    };
    await this.readiness(plan, block);
    await this.unchanged(block);
    return this.retain(plan);
  }
  private validateBasket(input: Basket): Basket {
    const b = clone(input);
    if (
      !Array.isArray(b.assets) ||
      b.assets.length === 0 ||
      b.assets.length > 10 ||
      b.assets.length !== b.amounts.length ||
      b.routes.length !== b.assets.length
    )
      throw new Error("Basket must contain 1–10 assets and matching amounts/routes");
    if (b.executionRoutes) {
      if (b.executionRoutes.length !== b.assets.length) throw new Error("Typed route count differs from basket");
      b.executionRoutes = b.executionRoutes.map(parseExecutionRoute);
    }
    b.assets = b.assets.map(asAddress);
    b.assets.forEach((a, i) => {
      if (i > 0 && BigInt(a) <= BigInt(b.assets[i - 1]))
        throw new Error("Basket assets must be strictly sorted and unique");
      positive(b.amounts[i], "basket amount");
      if (!Array.isArray(b.routes[i])) throw new Error("Invalid basket route");
    });
    return b;
  }
  private stored(plan: PreparedAction): PreparedAction {
    const trusted = this.plans.get(plan.id);
    const { id: _, ...body } = plan;
    if (!trusted || hashValue(body) !== plan.id || this.executed.has(plan.id))
      throw new Error("Plan is unknown, changed or already executed; prepare it again");
    return clone(trusted);
  }
  private async signerFor(plan: PreparedAction): Promise<Signer> {
    const signer = await this.signerForAccount(plan.binding.account, plan.binding.chainId);
    const current = await this.block();
    if ((await signer.provider!.getBlock(current.number))?.hash !== current.hash)
      throw new Error(
        "Wallet and frontend snapshot mismatch. Connect the wallet to the configured fork and review again.",
      );
    return signer;
  }
  async signerForAccount(account: Address, chainId: number): Promise<Signer> {
    requireExecution(this.manifest);
    if (chainId !== this.manifest.chainId) throw new Error("Wallet deployment changed");
    const signer = await this.signerResolver();
    if (!signer.provider) throw new Error("Wallet signer has no provider");
    const [address, network] = await Promise.all([signer.getAddress(), signer.provider.getNetwork()]);
    if (!sameAddress(address, account) || network.chainId !== BigInt(chainId))
      throw new Error("Wallet account or chain changed; prepare a fresh plan");
    return signer;
  }
  private async fresh(plan: PreparedAction): Promise<BlockRef> {
    if (
      plan.binding.chainId !== this.manifest.chainId ||
      !sameAddress(plan.binding.factory, this.manifest.contracts.factory)
    )
      throw new Error("Plan deployment mismatch");
    const block = await this.block();
    await this.requireApprovalState(plan.binding.account, block);
    if (block.timestamp >= plan.binding.expiresAt) throw new Error("Plan expired; prepare a fresh quote");
    await this.unchanged(plan.binding.block);
    await this.validateDeployment(block);
    if (plan.kind === "create" && plan.draft) {
      for (let i = 0; i < plan.draft.basket.assets.length; i++) {
        const basket = plan.draft.basket;
        const eligibility = await assessConstituent(
          this.provider,
          this.manifest,
          basket.assets[i],
          block,
          basket.routes[i],
          this.deployments,
        );
        if (!basket.executionRoutes && plan.draft.mode === "withQuote" && !eligibility.route)
          throw new Error(eligibility.routeReason || "Constituent funding route is unavailable. Review again.");
        if (basket.executionRoutes)
          await new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider).validateTypedRoute(
            encodeExecutionRoute(basket.executionRoutes[i]),
            this.manifest.settlementToken,
            basket.assets[i],
            { blockTag: block.number },
          );
      }
      await this.unchanged(block);
    }
    if (plan.request) {
      const m = await this.market(plan.request.vault, block, plan.binding.account);
      if (plan.kind === "depositUsdt" || plan.kind === "redeemUsdt") {
        const { router } = await verifyUsdtRoute(this.provider, this.manifest, block.number);
        if (!sameAddress(plan.transaction.to, router)) throw new Error("USDT router changed. Prepare a fresh plan.");
      }
      if (plan.kind === "claimRewards") {
        if (!this.venue?.rewardClaim) throw new Error("Reward claims are unavailable");
        const fresh = await this.venue.rewardClaim(
          {
            provider: this.provider,
            manifest: this.manifest,
            account: plan.binding.account,
            block,
            deployments: this.deployments,
          },
          m.token.address,
        );
        if (hashValue(fresh) !== hashValue(plan.transaction))
          throw new Error("Reward tracker, recipient or claim changed; prepare again");
      }
    }
    return block;
  }
  /** Approval-only transaction phase. No portfolio action is submitted here.
   * The caller must reprepare and review a new quote after allowances change. */
  async approve(input: PreparedAction, onProgress?: (progress: Progress) => void): Promise<void> {
    if (this.writing) throw new Error("Another wallet operation is in progress");
    const plan = this.stored(input);
    this.writing = true;
    try {
      onProgress?.({ stage: "validating" });
      await this.fresh(plan);
      await this.signerFor(plan);
      const review = reviewAction(plan);
      if (review.kind !== "approvalRequired")
        throw new Error("Review an operation requiring a bounded approval first.");
      for (const requirement of plan.approvals) {
        let signer = await this.signerFor(plan);
        const token = new Contract(requirement.token.address, ERC20_ABI, signer);
        const balance = await token.balanceOf(plan.binding.account);
        if (balance < requirement.amount) throw new Error(`Insufficient ${requirement.token.symbol} balance`);
        let allowance: bigint = await token.allowance(plan.binding.account, requirement.spender);
        if (allowance >= requirement.amount) continue;
        // Zero first supports tokens that disallow nonzero-to-nonzero approvals.
        const values = allowance === 0n ? [requirement.amount] : [0n, requirement.amount];
        for (const value of values) {
          await this.fresh(plan);
          signer = await this.signerFor(plan);
          const contract = new Contract(requirement.token.address, ERC20_ABI, signer);
          const reviewed = review.steps.some(
            (s) =>
              sameAddress(s.token, requirement.token.address) &&
              sameAddress(s.spender, requirement.spender) &&
              s.amount === value,
          );
          if (!reviewed || !(await contract.approve.staticCall(requirement.spender, value)))
            throw new Error("Approval changed or failed simulation. Prepare a new review.");
          onProgress?.({
            stage: "approving",
            token: requirement.token.address,
            message:
              value === 0n
                ? "Reset the existing allowance."
                : `Approve ${requirement.token.symbol} for the reviewed amount`,
          });
          const call = {
            to: requirement.token.address,
            value: 0n,
            data: contract.interface.encodeFunctionData("approve", [requirement.spender, value]),
          };
          const receipt = await trackedTransaction(
            this,
            { ...plan.binding, review: plan.id, step: value === 0n ? "reset" : "approval", call },
            signer,
            (p) => onProgress?.({ ...p, token: requirement.token.address }),
          );
          this.approvalBlocks.set(plan.binding.account, { number: receipt.blockNumber, hash: receipt.blockHash });
          const head = await this.block();
          await this.requireApprovalState(plan.binding.account, head);
          const allowanceAtHead = await new Contract(call.to, ERC20_ABI, this.provider).allowance(
            plan.binding.account,
            requirement.spender,
            { blockTag: head.number },
          );
          if (allowanceAtHead !== value) throw new Error("Approval did not establish the reviewed allowance.");
          await this.unchanged(head);
          onProgress?.({
            stage: "success",
            hash: receipt.hash,
            token: requirement.token.address,
            transactionStatus: "confirmed",
            message: "Token approval confirmed.",
          });
        }
        allowance = await token.allowance(plan.binding.account, requirement.spender);
        if (allowance < requirement.amount) throw new Error("Approval did not establish the requested allowance");
      }
      // Any subsequent funded operation must be prepared from post-approval state.
      this.plans.delete(plan.id);
      onProgress?.({
        stage: "success",
        message: "Approval confirmed. Prepare and review a fresh quote before executing.",
      });
    } finally {
      this.writing = false;
    }
  }
  async execute(
    input: PreparedAction,
    onProgress?: (progress: Progress) => void,
  ): Promise<ExecutionResult & { evidence?: LaunchEvidence }> {
    if (this.writing) throw new Error("Another wallet operation is in progress");
    const plan = this.stored(input);
    if (reviewAction(plan).kind !== "readyToSubmit")
      throw new Error(
        "Action is not executable. Complete approvals and prepare a successful reviewed simulation first.",
      );
    if (plan.request && isLimitRequest(plan.request)) {
      const request = plan.request;
      const minimum =
        request.kind === "redeemUsdt"
          ? request.minUsdt
          : request.kind === "redeemQuote"
            ? request.minQuote
            : request.minOut;
      positive(minimum, "minimum output");
    }
    this.writing = true;
    try {
      onProgress?.({ stage: "validating" });
      let block = await this.fresh(plan);
      await this.signerFor(plan);
      const approvals = await this.requirements(
        plan.approvals.map((x) => ({ token: x.token.address, spender: x.spender, amount: x.amount })),
        plan.binding.account,
        block,
      );
      if (approvals.some((x) => x.balance < x.amount || x.allowance < x.amount))
        throw new Error("Balance or allowance changed. Approve and prepare a fresh plan.");
      onProgress?.({ stage: "simulating" });
      await this.simulate(plan, block);
      let signer = await this.signerFor(plan);
      const estimate = await signer.estimateGas({ ...plan.transaction, from: plan.binding.account });
      const padded = (estimate * 120n) / 100n;
      const gasLimit =
        plan.transaction.gasLimit && plan.transaction.gasLimit > padded ? plan.transaction.gasLimit : padded;
      block = await this.fresh(plan);
      signer = await this.signerFor(plan);
      // Re-simulate the exact call immediately before requesting a wallet signature.
      await this.simulate(plan, block);
      onProgress?.({ stage: "writing" });
      let originalHash: string | undefined;
      const { receipt, evidence } = await trackedOutcome(
        this,
        {
          ...plan.binding,
          review: plan.id,
          step: plan.kind,
          call: plan.transaction,
          ...(plan.nativePlan && {
            launch: { share: plan.nativePlan.predictedToken, vault: plan.nativePlan.predictedVault },
          }),
        },
        signer,
        (p) => {
          if (p.hash) {
            originalHash ??= p.hash;
            this.executed.add(plan.id);
            this.plans.delete(plan.id);
          }
          onProgress?.(p);
        },
        undefined,
        gasLimit,
      );
      const result: ExecutionResult = {
        hash: receipt.hash,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        ...(originalHash && receipt.hash !== originalHash ? { replacedHash: originalHash } : {}),
      };
      onProgress?.({
        stage: "success",
        hash: receipt.hash,
        transactionStatus: "confirmed",
        ...(result.replacedHash ? { replacedHash: result.replacedHash } : {}),
      });
      return evidence ? { ...result, evidence, createdVault: evidence.vault, createdToken: evidence.share } : result;
    } finally {
      this.writing = false;
    }
  }
  async executeLaunch(plan: PreparedAction, onProgress?: (progress: Progress) => void) {
    if (plan.kind !== "create") throw new Error("Expected a prepared launch");
    const result = await this.execute(plan, onProgress);
    if (!result.evidence) throw new Error("Missing verified launch evidence.");
    return { ...result, evidence: result.evidence };
  }
}
