import { IndexReadCache } from "./readCache";
import { trackedOutcome, trackedTransaction } from "../live/recovery";
import type { QuickBuyProgress } from "../live/quickBuy";
import { requireConstituentAtSnapshot } from "../live/constituentAvailability";
import { isForkMetadataUri } from "./identity";
import { Contract, Interface, JsonRpcProvider, ZeroAddress, hexlify, randomBytes, solidityPacked, type Signer, type TransactionReceipt } from "ethers";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "./abi";
import type { IndexCreateInput, IndexDeployment, IndexMarket, IndexQuote } from "./types";
import type { Address, BlockRef, ExecutionRoute, TokenMeta, PoolKey } from "../live/types";
import { asAddress, hashValue, parseTokenAmount, sameAddress } from "../live/units";
import { decodeExecutionRoute, encodeExecutionRoute } from "../live/executionRoutes";
import { discoverV3BasketRoutes, quoteV3BasketCandidates, BASKET_V3_QUOTER } from "../live/basketRoutes";
import { BASE_POOL_MANAGER, readV4SpotStates, spotRatioForRoute, storedV3Spot, type SpotRatio } from "../live/valuation";
import { BASE_V4_QUOTER, quoteV4BasketExactOutput } from "../live/v4BasketQuote";
import { EXECUTOR_ABI } from "../live/abi";
import { readBaseBankrPool } from "../live/venues/bankr-routes";
import nativeAbi from "../live/venues/clanker-route-abis.json";

const WAD = 10n ** 18n, BPS = 10000n;
const NATIVE_FACTORY = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const NATIVE_HOOK = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const V3_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const WETH = "0x4200000000000000000000000000000000000006";
const factoryInterface = new Interface(INDEX_FACTORY_ABI), vaultInterface = new Interface(INDEX_VAULT_ABI);
export function parseSlippage(text: string): bigint {
  const value = parseTokenAmount(text, 2);
  if (value < 1n || value > 1000n) throw new Error("Slippage must be between 0.01% and 10%.");
  return value;
}
export function normalizePicks(picks: IndexCreateInput["picks"]) {
  if (picks.length < 1 || picks.length > 10) throw new Error("Choose one to ten basket assets.");
  const rows = picks.map(p => ({ address: asAddress(p.address), weight: parseTokenAmount(p.weight, 2) }));
  if (rows.some(r => r.weight <= 0n) || rows.reduce((n, r) => n + r.weight, 0n) !== BPS) throw new Error("Positive basket weights must total 100%.");
  if (new Set(rows.map(r => r.address.toLowerCase())).size !== rows.length) throw new Error("Choose each basket asset once.");
  return rows.sort((a, b) => BigInt(a.address) < BigInt(b.address) ? -1 : 1);
}
export function quoteFingerprint(quote: Omit<IndexQuote, "fingerprint"> | IndexQuote): string {
  const { fingerprint: _ignored, ...rest } = quote as IndexQuote;
  return hashValue(rest);
}
export class WalletForkError extends Error {
  constructor(readonly forkReason: "behind" | "mismatch" | "rpc", readonly blockNumber: number,
    readonly appHash: string, readonly walletHash?: string) {
    super(forkReason === "mismatch" ? "Wallet and app are connected to different forks. Update your wallet RPC to the app's configured network, then refresh the quote."
      : forkReason === "behind" ? "Wallet RPC is behind or cannot find the app's block. Check the wallet RPC, then retry."
      : "Wallet RPC could not be reached. Check your wallet connection, then retry.");
    this.name = "WalletForkError";
  }
}

export class IndexClient {
  private readonly tokenReads = new IndexReadCache<TokenMeta>(512);
  private readonly ratioReads = new IndexReadCache<SpotRatio | undefined>(512);
  private readonly wiringReads = new IndexReadCache<void>(4);
  private readKey(block: BlockRef, identity: unknown): string {
    return hashValue([this.manifest, block.number, block.hash, identity]);
  }
  constructor(readonly manifest: IndexDeployment, readonly provider: JsonRpcProvider) {}
  async block(): Promise<BlockRef> {
    const b = await this.provider.getBlock("latest");
    if (!b?.hash) throw new Error("Chain block is unavailable.");
    return { number: b.number, hash: b.hash, timestamp: b.timestamp };
  }
  async validate(block: BlockRef): Promise<void> {
    if ((await this.provider.getNetwork()).chainId !== BigInt(this.manifest.chainId)) throw new Error("Wrong chain for this deployment.");
    await this.wiringReads.read(this.readKey(block, "wiring"), () => this.validateWiring(block));
    await this.unchanged(block);
  }
  private async validateWiring(block: BlockRef): Promise<void> {
    const f = new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider), at = { blockTag: block.number };
    const [model, version, implementation, quote, executor] = await Promise.all([f.issuanceModel(at), f.executionVersion(at), f.implementation(at), f.settlementToken(at), f.executor(at)]);
    if (model !== "deposit" || version !== 2n || !sameAddress(implementation, this.manifest.contracts.implementation) ||
      !sameAddress(quote, this.manifest.settlementToken) || !sameAddress(executor, this.manifest.contracts.executor)) throw new Error("Index deployment wiring mismatch.");
    const e = new Contract(executor, EXECUTOR_ABI, this.provider);
    const [manager, factory, router, weth] = await Promise.all([e.manager(at), e.v3Factory(at), e.v3Router(at), e.weth(at)]);
    if (!sameAddress(manager, BASE_POOL_MANAGER) || !sameAddress(factory, V3_FACTORY) || !sameAddress(router, V3_ROUTER) || !sameAddress(weth, WETH)) throw new Error("Unexpected route executor.");
    await this.unchanged(block);
  }
  async unchanged(block: BlockRef) {
    if ((await this.provider.getBlock(block.number))?.hash !== block.hash) {
      // Number-tagged RPC reads may have observed the replacement block. Do not
      // reuse them if the original hash later becomes canonical again.
      this.tokenReads.clear();
      this.ratioReads.clear();
      this.wiringReads.clear();
      throw new Error("Chain snapshot changed. Refresh the quote.");
    }
  }
  async token(address: Address, block: BlockRef): Promise<TokenMeta> {
    return this.tokenReads.read(this.readKey(block, address.toLowerCase()), () => this.readToken(address, block));
  }
  private async readToken(address: Address, block: BlockRef): Promise<TokenMeta> {
    if (await this.provider.getCode(address, block.number) === "0x") throw new Error(`No token at ${address}.`);
    const t = new Contract(address, INDEX_ERC20_ABI, this.provider), at = { blockTag: block.number };
    const [name, symbol, decimals] = await Promise.all([t.name(at), t.symbol(at), t.decimals(at)]);
    if (decimals < 0n || decimals > 18n) throw new Error("Token decimals are unsupported.");
    return { address, name: String(name).slice(0, 200), symbol: String(symbol).slice(0, 80), decimals: Number(decimals) };
  }
  async route(address: Address, block: BlockRef): Promise<{ route: ExecutionRoute; ratio: SpotRatio }> {
    if (sameAddress(address, this.manifest.settlementToken)) return { route: { kind: "v4", pools: [] }, ratio: { numerator: 1n, denominator: 1n } };
    await requireConstituentAtSnapshot(this.provider, this.manifest.chainId, address, block);
    let route = this.manifest.assets?.find(a => sameAddress(a.address, address))?.route;
    if (!route) {
      const f = new Contract(NATIVE_FACTORY, nativeAbi.factory, this.provider), at = { blockTag: block.number };
      if (await f.isLaunchToken(address, at)) {
        const rights = await f.creatorRights(address, at), hook = new Contract(NATIVE_HOOK, nativeAbi.hook, this.provider);
        const c = await hook.poolConfig(rights.poolId, at);
        if (c.initialized && sameAddress(c.token, address) && sameAddress(c.quoteToken, this.manifest.settlementToken)) {
          const [currency0, currency1] = BigInt(address) < BigInt(c.quoteToken) ? [address, asAddress(c.quoteToken)] : [asAddress(c.quoteToken), address];
          route = { kind: "v4", pools: [{ currency0, currency1, hooks: asAddress(NATIVE_HOOK), fee: 0, tickSpacing: Number(await f.tickSpacing(at)) }] };
        }
      }
    }
    let unsupportedBankrQuote: Address | undefined;
    if (!route) {
      const registration = await readBaseBankrPool(this.provider, address, block);
      if (registration) {
        if (registration.tradingStart > BigInt(block.timestamp) || registration.balanceLimitEnd > BigInt(block.timestamp)) {
          throw new Error("Bankr trading or transfer restrictions are active for this asset.");
        }
        if (sameAddress(registration.quote, this.manifest.settlementToken)) {
          route = { kind: "v4", pools: [registration.pool] };
        } else {
          unsupportedBankrQuote = registration.quote;
        }
      }
    }
    if (!route) {
      const discovery = await discoverV3BasketRoutes(this.provider, address, block);
      const candidate = discovery.candidates[0];
      if (!candidate) {
        if (unsupportedBankrQuote) throw new Error(`This Bankr asset trades against ${sameAddress(unsupportedBankrQuote, WETH) ? "WETH" : unsupportedBankrQuote}. No supported USDC funding route is available on this snapshot. Remove this asset or choose a USDC-quoted Bankr asset; mixed V3/V4 funding routes are not supported.`);
        throw new Error(`No liquid USDC route for ${address}.`);
      }
      route = candidate.route;
    }
    await new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider).validateTypedRoute(encodeExecutionRoute(route), this.manifest.settlementToken, address, { blockTag: block.number });
    const ratio = await this.ratio(address, route, block);
    if (!ratio) throw new Error(`No active price for ${address}.`);
    return { route, ratio };
  }
  async ratio(address: Address, route: ExecutionRoute, block: BlockRef): Promise<SpotRatio | undefined> {
    return this.ratioReads.read(this.readKey(block, [address.toLowerCase(), route]),
      () => this.readRatio(address, route, block), value => value !== undefined);
  }
  private async readRatio(address: Address, route: ExecutionRoute, block: BlockRef): Promise<SpotRatio | undefined> {
    if (sameAddress(address, this.manifest.settlementToken)) return { numerator: 1n, denominator: 1n };
    return route.kind === "v3" ? storedV3Spot(this.provider, route, block) : spotRatioForRoute(this.manifest.settlementToken, address, route.pools,
      await readV4SpotStates(this.provider, BASE_POOL_MANAGER, route.pools, block));
  }
  async cost(address: Address, route: ExecutionRoute, amount: bigint, block: BlockRef): Promise<bigint> {
    if (amount <= 0n) throw new Error("Deposit is too small for one of the basket assets.");
    if (sameAddress(address, this.manifest.settlementToken)) return amount;
    if (route.kind === "v4") return quoteV4BasketExactOutput(this.provider, this.manifest.settlementToken, address, route.pools, amount, block);
    const result = await quoteV3BasketCandidates(this.provider, { candidates: [{ route, pools: [], spotRatio: { numerator: 1n, denominator: 1n } }], issues: [] }, amount, block);
    if (result.status !== "available") throw new Error(`This deposit amount cannot be quoted for ${address}.`);
    return result.amountIn;
  }
  private quote(value: Omit<IndexQuote, "fingerprint">): IndexQuote { return { ...value, fingerprint: quoteFingerprint(value) }; }
  async prepareCreate(account: Address, input: IndexCreateInput): Promise<IndexQuote> {
    if (!input.name.trim() || input.name.length > 50 || !input.symbol.trim() || input.symbol.length > 25) throw new Error("Enter a name up to 50 characters and symbol up to 25 characters.");
    const metadataURI = input.metadataURI ?? "data:application/json," + encodeURIComponent(JSON.stringify({ name: input.name.trim(), symbol: input.symbol.trim(), description: input.description.trim() }));
    if (!/^(data:application\/json,|https:\/\/|ipfs:\/\/)/.test(metadataURI) && !isForkMetadataUri(metadataURI, this.manifest.chainId)) throw new Error("Unsupported metadata URI.");
    if (new TextEncoder().encode(metadataURI).length > 2048) throw new Error("Identity metadata is too long to store inline. Use a published image URL and shorten the description.");
    const picks = normalizePicks(input.picks), budget = parseTokenAmount(input.budgetUsdc, 6), slip = parseSlippage(input.slippagePercent);
    if (budget <= 0n) throw new Error("Enter a positive USDC backing budget.");
    const block = await this.block(); await this.validate(block);
    const rows = [];
    for (const pick of picks) {
      const token = await this.token(pick.address, block), { route, ratio } = await this.route(pick.address, block);
      const allocated = budget * pick.weight / BPS * BPS / (BPS + slip);
      rows.push({ token, route, amount: allocated * ratio.numerator / ratio.denominator });
    }
    let estimated = 0n;
    for (let attempt = 0; attempt < 5; attempt++) {
      estimated = 0n;
      for (const r of rows) {
        if (r.route.kind === "v3") {
          const discovery = await discoverV3BasketRoutes(this.provider, r.token.address, block);
          const result = await quoteV3BasketCandidates(this.provider, discovery, r.amount, block);
          if (result.status !== "available") throw new Error(`No executable USDC quote for ${r.token.symbol} at this amount.`);
          r.route = result.route; estimated += result.amountIn;
        } else estimated += await this.cost(r.token.address, r.route, r.amount, block);
      }
      if (estimated * (BPS + slip) <= budget * BPS) break;
      const factor = budget * BPS / (BPS + slip);
      rows.forEach(r => { r.amount = r.amount * factor / estimated; });
      if (attempt === 4) throw new Error("Could not fit this basket inside the USDC budget. Reduce the amount or change the basket.");
    }
    const deadline = BigInt(block.timestamp + 300), salt = hexlify(randomBytes(32));
    const predictedVault = asAddress(await new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider).predictVault(account, salt, { blockTag: block.number }));
    const data = factoryInterface.encodeFunctionData("createPortfolio", [{ name: input.name.trim(), symbol: input.symbol.trim(), metadataURI, salt,
      assets: rows.map(r => r.token.address), amounts: rows.map(r => r.amount), routes: rows.map(r => encodeExecutionRoute(r.route)), maxQuote: budget, deadline }]);
    await this.unchanged(block);
    return this.quote({ kind: "create", binding: { account, chainId: this.manifest.chainId, factory: this.manifest.contracts.factory, block, deadline },
      to: this.manifest.contracts.factory, data, spender: this.manifest.contracts.factory, maxUsdc: budget, estimatedUsdc: estimated, shares: estimated * 10n ** 12n, rows, predictedVault });
  }
  async market(address: Address, account?: Address, supplied?: BlockRef): Promise<IndexMarket> {
    const block = supplied ?? await this.block(); await this.validate(block);
    const at = { blockTag: block.number }, f = new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider);
    if (!await f.isVault(address, at)) throw new Error("Unregistered portfolio.");
    const v = new Contract(address, INDEX_VAULT_ABI, this.provider);
    const [name, symbol, metadataURI, creator, supply, userShares, assets, closed, factory, executor, settlement] = await Promise.all([
      v.name(at), v.symbol(at), v.metadataURI(at), v.creator(at), v.totalSupply(at), account ? v.balanceOf(account, at) : 0n,
      v.constituents(at), v.closed(at), v.factory(at), v.executor(at), v.settlementToken(at)]);
    if (!sameAddress(factory, this.manifest.contracts.factory) || !sameAddress(executor, this.manifest.contracts.executor) || !sameAddress(settlement, this.manifest.settlementToken)) throw new Error("Portfolio wiring mismatch.");
    const holdings = [];
    for (const raw of assets) {
      const asset = asAddress(raw), token = await this.token(asset, block), route = decodeExecutionRoute(await v.executionRoute(asset, at));
      const amount: bigint = await v.collateralBalance(asset, at);
      const ratio = await this.ratio(asset, route, block).catch(() => undefined);
      holdings.push({ token, amount, route, valueUsdc: ratio ? amount * ratio.denominator / ratio.numerator : undefined });
    }
    const backingUsdc = holdings.every(h => h.valueUsdc !== undefined) ? holdings.reduce((n, h) => n + h.valueUsdc!, 0n) : undefined;
    await this.unchanged(block);
    return { address, name, symbol, metadataURI, creator: asAddress(creator), supply, userShares, holdings, backingUsdc, closed, block };
  }
  async markets(account?: Address): Promise<IndexMarket[]> {
    const block = await this.block(); await this.validate(block);
    const addresses: Address[] = [];
    for (let from = this.manifest.deploymentBlock; from <= block.number; from += 2000) {
      const logs = await this.provider.getLogs({ address: this.manifest.contracts.factory, fromBlock: from, toBlock: Math.min(from + 1999, block.number), topics: [factoryInterface.getEvent("PortfolioCreated")!.topicHash] });
      for (const log of logs) { const parsed = factoryInterface.parseLog(log); if (parsed) addresses.push(asAddress(parsed.args.vault)); }
    }
    const markets = [];
    for (const address of [...new Set(addresses)].reverse()) markets.push(await this.market(address, account, block));
    return markets;
  }
  async prepareDeposit(account: Address, address: Address, budgetText: string, slippage: string): Promise<IndexQuote> {
    const market = await this.market(address, account), block = market.block;
    if (market.closed || !market.backingUsdc || market.supply === 0n) throw new Error("Portfolio is closed or cannot be valued.");
    const budget = parseTokenAmount(budgetText, 6), slip = parseSlippage(slippage);
    if (budget <= 0n) throw new Error("Enter a positive deposit.");
    let shares = budget * market.supply / market.backingUsdc * BPS / (BPS + slip), estimated = 0n;
    const v = new Contract(address, INDEX_VAULT_ABI, this.provider); let rows: IndexQuote["rows"] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!shares) throw new Error("Deposit is too small.");
      const amounts: bigint[] = Array.from(await v.previewDeposit(shares, { blockTag: block.number }));
      rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
      estimated = 0n;
      for (const r of rows) estimated += await this.cost(r.token.address, r.route, r.amount, block);
      if (estimated * (BPS + slip) <= budget * BPS) break;
      // Leave one basis point for integer rounding in per-asset exact-output quotes.
      shares = shares * budget * (BPS - 1n) / ((BPS + slip) * estimated);
      if (attempt === 4) throw new Error("Deposit cannot fit its USDC limit.");
    }
    const deadline = BigInt(block.timestamp + 300);
    await this.unchanged(block);
    return this.quote({ kind: "deposit", binding: { account, chainId: this.manifest.chainId, factory: this.manifest.contracts.factory, block, deadline },
      to: address, data: vaultInterface.encodeFunctionData("depositQuote", [shares, budget, deadline]), spender: address, maxUsdc: budget, estimatedUsdc: estimated, shares, rows });
  }
  async proceeds(address: Address, route: ExecutionRoute, amount: bigint, block: BlockRef): Promise<bigint> {
    if (!amount) return 0n;
    if (sameAddress(address, this.manifest.settlementToken)) return amount;
    if (route.kind === "v3") {
      const tokens = [...route.tokens].reverse(), fees = [...route.fees].reverse(), types = ["address"], values: Array<string | number> = [tokens[0]];
      fees.forEach((fee, i) => { types.push("uint24", "address"); values.push(fee, tokens[i + 1]); });
      const q = new Contract(BASKET_V3_QUOTER, ["function quoteExactInput(bytes,uint256) returns(uint256 amountOut,uint160[],uint32[],uint256 gasEstimate)"], this.provider);
      return (await q.quoteExactInput.staticCall(solidityPacked(types, values), amount, { blockTag: block.number })).amountOut;
    }
    let current = address;
    const path = [...route.pools].reverse().map(p => { const next = sameAddress(current, p.currency0) ? p.currency1 : p.currency0;
      current = next; return { intermediateCurrency: next, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks, hookData: "0x" }; });
    const q = new Contract(BASE_V4_QUOTER, ["function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountOut,uint256 gasEstimate)"], this.provider);
    return (await q.quoteExactInput.staticCall({ exactCurrency: address, path, exactAmount: amount }, { blockTag: block.number })).amountOut;
  }
  async prepareRedeem(account: Address, address: Address, sharesText: string, slippage: string, inKind = false): Promise<IndexQuote> {
    const market = await this.market(address, account), shares = parseTokenAmount(sharesText, 18), block = market.block;
    if (!shares || shares > market.userShares) throw new Error("Enter shares within your wallet balance.");
    const amounts: bigint[] = Array.from(await new Contract(address, INDEX_VAULT_ABI, this.provider).previewRedeem(shares, { blockTag: block.number }));
    const rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
    let estimated = 0n;
    if (!inKind) for (const r of rows) estimated += await this.proceeds(r.token.address, r.route, r.amount, block);
    const min = estimated * (BPS - parseSlippage(slippage)) / BPS, deadline = BigInt(block.timestamp + 300);
    if (!inKind && min === 0n) throw new Error("Redemption is too small for a USDC quote. Use return basket assets.");
    await this.unchanged(block);
    return this.quote({ kind: inKind ? "redeemInKind" : "redeem", binding: { account, chainId: this.manifest.chainId, factory: this.manifest.contracts.factory, block, deadline }, to: address,
      data: inKind ? vaultInterface.encodeFunctionData("redeemInKind", [shares, deadline]) : vaultInterface.encodeFunctionData("redeemQuote", [shares, min, deadline]),
      maxUsdc: 0n, estimatedUsdc: estimated, shares, rows });
  }
  async checkQuote(q: IndexQuote, signer: Signer): Promise<void> {
    if (quoteFingerprint(q) !== q.fingerprint || q.binding.chainId !== this.manifest.chainId || !sameAddress(q.binding.factory, this.manifest.contracts.factory)) throw new Error("Quote changed. Prepare it again.");
    if (!sameAddress(await signer.getAddress(), q.binding.account) || !signer.provider || (await signer.provider.getNetwork()).chainId !== BigInt(q.binding.chainId)) throw new Error("Wallet changed. Prepare the quote again.");
    const block = await this.block();
    if (BigInt(block.timestamp) > q.binding.deadline || block.number - q.binding.block.number > 20) throw new Error("Quote expired. Prepare it again.");
    await this.unchanged(q.binding.block);
    // Hold the target height fixed while a lagging wallet catches up. Never retry a
    // confirmed hash mismatch, or accept a common ancestor instead of this head.
    for (const expected of [q.binding.block, block]) {
      for (let attempt = 0; ; attempt++) {
        let walletBlock;
        try { walletBlock = await signer.provider.getBlock(expected.number); }
        catch { throw new WalletForkError("rpc", expected.number, expected.hash); }
        if (walletBlock?.hash) {
          if (walletBlock.hash !== expected.hash) throw new WalletForkError("mismatch", expected.number, expected.hash, walletBlock.hash);
          break;
        }
        if (attempt === 2) throw new WalletForkError("behind", expected.number, expected.hash);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    // Catch a reset/reorg or quote expiry while waiting for the wallet.
    await this.unchanged(q.binding.block); await this.unchanged(block);
    const latest = await this.block();
    if (BigInt(latest.timestamp) > q.binding.deadline || latest.number - q.binding.block.number > 20) throw new Error("Quote expired. Prepare it again.");
    await this.validate(latest);
  }
  private verifyCall(q: IndexQuote): void {
    const deadline = q.binding.deadline;
    if (q.kind === "create") {
      const [config] = factoryInterface.decodeFunctionData("createPortfolio", q.data);
      if (!q.predictedVault || !q.spender || !sameAddress(q.to, this.manifest.contracts.factory)
        || !sameAddress(q.spender, q.to) || config.maxQuote !== q.maxUsdc || config.deadline !== deadline
        || q.rows.length !== config.assets.length || q.rows.some((row, i) =>
          !sameAddress(row.token.address, config.assets[i]) || row.amount !== config.amounts[i]
          || hashValue(row.route) !== hashValue(decodeExecutionRoute(config.routes[i]))))
        throw new Error("Index creation calldata differs from the reviewed basket.");
      return;
    }
    const method = q.kind === "deposit" ? "depositQuote" : q.kind === "redeem" ? "redeemQuote" : "redeemInKind";
    const args = vaultInterface.decodeFunctionData(method, q.data);
    if (q.shares <= 0n || args[0] !== q.shares || args.at(-1) !== deadline
      || (q.kind === "deposit" ? !q.spender || !sameAddress(q.spender, q.to) || args[1] !== q.maxUsdc : !!q.spender)
      || (q.kind === "redeem" && args[1] <= 0n)) throw new Error("Index call differs from the reviewed limits.");
  }
  async execute(q: IndexQuote, signer: Signer, progress: (message: string) => void = () => {}, isCurrent: (scope?: string) => boolean = () => true, observe: (p: QuickBuyProgress) => void = () => {}): Promise<TransactionReceipt> {
    return (await this.submit(q, signer, progress, isCurrent, observe)).receipt;
  }
  async executeLaunch(q: IndexQuote, signer: Signer, progress: (message: string) => void, isCurrent: () => boolean) {
    if (q.kind !== "create") throw new Error("Expected an index launch quote.");
    const { evidence } = await this.submit(q, signer, progress, isCurrent, () => {});
    if (!evidence) throw new Error("Missing verified launch evidence.");
    return evidence;
  }
  private async submit(q: IndexQuote, signer: Signer, progress: (message: string) => void, isCurrent: (scope?: string) => boolean, observe: (p: QuickBuyProgress) => void) {
    const current = (scope?: string) => { if (!isCurrent(scope)) throw new Error("Wallet account or network changed. Prepare the quote again."); };
    current();
    await this.checkQuote(q, signer);
    this.verifyCall(q);
    const base = { account: q.binding.account, block: q.binding.block, expiresAt: Number(q.binding.deadline), review: q.fingerprint };
    let minimumBlock = q.binding.block.number;
    if (q.spender) {
      const token = new Contract(this.manifest.settlementToken, INDEX_ERC20_ABI, signer);
      if (await token.balanceOf(q.binding.account) < q.maxUsdc) throw new Error("Insufficient USDC for the reviewed maximum.");
      if (await token.allowance(q.binding.account, q.spender) < q.maxUsdc) {
        current();
        progress("Approve the USDC limit in your wallet.");
        observe({ kind: "approval", stage: "approving" });
        const call = { to: this.manifest.settlementToken, value: 0n,
          data: token.interface.encodeFunctionData("approve", [q.spender, q.maxUsdc]) };
        if (!await token.approve.staticCall(q.spender, q.maxUsdc, { from: base.account }))
          throw new Error("USDC approval simulation failed.");
        const receipt = await trackedTransaction(this, { ...base, step: "approval", call }, signer, p => {
          observe({ ...p, kind: "approval" });
          if (p.message || p.hash) progress(p.message ?? "Confirming USDC approval " + p.hash);
        }, current);
        current();
        minimumBlock = receipt.blockNumber;
        const block = await this.block();
        if (block.number < minimumBlock || (await this.provider.getBlock(minimumBlock))?.hash !== receipt.blockHash)
          throw new Error("Waiting for a canonical approval block. Refresh the review shortly.");
        const allowance = await new Contract(call.to, INDEX_ERC20_ABI, this.provider)
          .allowance(base.account, q.spender, { blockTag: block.number });
        if (allowance < q.maxUsdc) throw new Error("Approval did not establish the reviewed allowance.");
        await this.unchanged(block);
        observe({ kind: "approval", stage: "success", hash: receipt.hash, transactionStatus: "confirmed" });
      }
    }
    current();
    await this.checkQuote(q, signer);
    progress("Simulating the complete transaction…");
    const tx = { from: q.binding.account, to: q.to, data: q.data, value: 0n };
    const funded = await this.block();
    if (funded.number < minimumBlock) throw new Error("The RPC is behind the confirmed approval.");
    if (q.kind === "redeemInKind") {
      const amounts = await new Contract(q.to, INDEX_VAULT_ABI, this.provider)
        .previewRedeem(q.shares, { blockTag: funded.number });
      if (q.rows.length !== amounts.length || q.rows.some((row, i) => row.amount > amounts[i]))
        throw new Error("Redemption amounts changed. Review the basket again.");
    }
    const simulation = await this.provider.call({ ...tx, blockTag: funded.number });
    if (q.kind === "create" && (!q.predictedVault
      || !sameAddress(factoryInterface.decodeFunctionResult("createPortfolio", simulation)[0], q.predictedVault)))
      throw new Error("Index creation simulation returned a different vault.");
    await this.unchanged(funded);
    const gas = await this.provider.estimateGas(tx);
    await this.checkQuote(q, signer);
    current();
    progress(q.kind === "create" ? "Confirm portfolio creation in your wallet." : "Confirm the portfolio transaction in your wallet.");
    observe({ kind: "swap", stage: "writing" });
    const outcome = await trackedOutcome(this, {
      ...base, step: q.kind, call: tx, block: funded,
      ...(q.predictedVault && { launch: { vault: q.predictedVault, share: q.predictedVault } }),
    }, signer, p => {
      if (p.message || p.hash) progress(p.message ?? "Confirming " + p.hash);
      observe({ ...p, kind: "swap" });
    }, current, gas * 120n / 100n);
    progress(`Confirmed ${outcome.receipt.hash}`);
    return outcome;
  }
}
