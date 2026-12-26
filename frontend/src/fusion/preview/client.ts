import { Interface, TransactionReceipt, ZeroHash } from "ethers";
import { BASE_USDC } from "../../../../packages/fusion-read/src/routeQuotes";
import { demoAddr } from "../demo";
import { INDEX_VAULT_ABI, STRATEGY_FACTORY_ABI } from "../index/abi";
import { acceptedInput, IndexClient, normalizePicks, parseSlippage, quoteFingerprint } from "../index/client";
import { nestedVaultFees, strategyFeeQuote, vaultFeeConfig, vaultPrincipal } from "../index/feePolicy";
import { isForkMetadataUri } from "../index/identity";
import type { IndexCreateInput, IndexDeployment, IndexMarket, IndexQuote, IndexRoute } from "../index/types";
import { activityKey, activityScope, upsertActivity } from "../live/activity";
import { publishLaunchEvidence, type LaunchEvidence } from "../live/launchReceipt";
import type { QuickBuyProgress } from "../live/types";
import { validWeights } from "../live/strategyReview";
import type { Address, BlockRef, TokenMeta } from "../live/types";
import type { SpotRatio } from "../live/valuation";
import { asAddress, hashValue, parseTokenAmount } from "../live/units";
import { WAD, type PreviewMarket, type PreviewVault } from "./market";
import { metadataImage } from "./network";
import { PreviewProvider, previewRouteHash } from "./provider";

const BPS = 10_000n;
const QUOTE_SECONDS = 300;
/** Long enough to read each step a real wallet and chain would show. */
const STEP_MS = 500;
const NO_HOOK = "0x0000000000000000000000000000000000000000";
const vaultInterface = new Interface(INDEX_VAULT_ABI),
  factoryInterface = new Interface(STRATEGY_FACTORY_ABI);
const inlineMetadata = "data:application/json,";

const contract = (n: number) => asAddress(demoAddr(0xf0510 + n));
const PREVIEW_MANIFEST: IndexDeployment = {
  schemaVersion: 1,
  chainId: 31337,
  issuanceModel: "clanker-vault",
  executionVersion: 6,
  routePolicyVersion: 1,
  deploymentBlock: 1,
  settlementToken: asAddress(BASE_USDC),
  preview: contract(3),
  routeConfigHash: previewRouteHash,
  contracts: { factory: contract(0), implementation: contract(1), executor: contract(2) },
};

/** The app's trading client over the in-memory market. Quotes have the same shape and fee rules as the real
 * client's, so every review screen runs unchanged; "signing" only updates memory. */
export class PreviewIndexClient extends IndexClient {
  constructor(
    private readonly world: PreviewMarket,
    private readonly stepMs = STEP_MS,
  ) {
    super(PREVIEW_MANIFEST, new PreviewProvider(world, PREVIEW_MANIFEST));
  }

  override async validate(): Promise<void> {
    /* There is no deployment to verify. */
  }
  override async block(): Promise<BlockRef> {
    return this.world.block;
  }
  override async token(address: Address): Promise<TokenMeta> {
    if (address.toLowerCase() === PREVIEW_MANIFEST.settlementToken.toLowerCase())
      return { address, symbol: "USDC", name: "USD Coin", decimals: 6 };
    const found = this.world.token(address) ?? this.world.vault(address);
    if (!found) throw new Error(`No token at ${address}.`);
    return { address, name: found.name, symbol: found.symbol, decimals: 18 };
  }
  override async route(address: Address): Promise<{ route: IndexRoute; ratio: SpotRatio }> {
    if (this.world.vault(address)?.holdings.some(({ asset }) => this.world.vault(asset)))
      throw new Error("Only leaf vaults can be selected as constituents.");
    return { route: this.routeFor(address), ratio: { numerator: WAD, denominator: this.world.value(address, WAD) } };
  }
  override async cost(address: Address, _route: IndexRoute, amount: bigint): Promise<bigint> {
    return this.world.cost(address, amount);
  }
  override async proceeds(address: Address, _route: IndexRoute, amount: bigint): Promise<bigint> {
    return this.world.proceeds(address, amount);
  }

  override async market(address: Address, account?: Address): Promise<IndexMarket> {
    const vault = this.vaultAt(address),
      { world } = this;
    const holdings = await Promise.all(
      vault.holdings.map(async ({ asset, amount }) => ({
        token: await this.token(asset),
        amount,
        route: this.routeFor(asset),
        valueUsdc: world.value(asset, amount),
      })),
    );
    return {
      address: vault.address,
      name: vault.name,
      symbol: vault.symbol,
      metadataURI: vault.metadataURI,
      creator: vault.creator,
      supply: vault.supply,
      userShares: account ? world.shares(address) : 0n,
      holdings,
      backingUsdc: world.backing(vault),
      cashUsdc: vault.cash,
      closed: vault.supply === 0n,
      block: world.block,
    };
  }

  override async prepareCreate(account: Address, input: IndexCreateInput): Promise<IndexQuote> {
    const name = input.name.trim(),
      symbol = input.symbol.trim();
    if (!name || name.length > 50 || !symbol || symbol.length > 25)
      throw new Error("Enter a name up to 50 characters and symbol up to 25 characters.");
    const metadataURI = input.metadataURI ?? "";
    if (
      !metadataURI.startsWith(inlineMetadata) &&
      !isForkMetadataUri(metadataURI, PREVIEW_MANIFEST.chainId) &&
      !metadataURI.startsWith("https://")
    )
      throw new Error("Unsupported metadata URI.");
    const picks = await acceptedInput(normalizePicks(input.picks)),
      budget = await acceptedInput(parseTokenAmount(input.budgetUsdc, 6)),
      slippage = await acceptedInput(parseSlippage(input.slippagePercent));
    const fees = await acceptedInput(vaultFeeConfig(input.fees)),
      weights = input.fees?.weights;
    if (!validWeights(weights) || BigInt(weights[0]) !== fees.accumulationBps)
      throw new Error("The reviewed fee weights do not match this deployment.");
    const gross = (budget * BPS) / (BPS + slippage),
      principal = vaultPrincipal(gross, fees.depositRate);
    const rows = await Promise.all(
      picks.map(async ({ address, weight }) => {
        const child = this.world.vault(address),
          spend = (principal * weight) / BPS;
        const { route, ratio } = await this.route(address);
        const amount =
          ((child ? vaultPrincipal(spend, child.depositRate) : spend) * ratio.numerator) / ratio.denominator;
        return { token: await this.token(address), route, amount };
      }),
    );
    const deadline = this.deadline();
    const scope = await acceptedInput(await activityScope(this, account));
    const intentId = hashValue([
      scope,
      input.draftId,
      name,
      symbol,
      metadataURI,
      picks,
      weights,
      this.world.block.number,
    ]);
    const config = {
      name,
      symbol,
      metadataURI,
      salt: intentId,
      assets: rows.map((row) => row.token.address),
      amounts: rows.map((row) => row.amount),
      maxQuote: budget,
      deadline,
      fees,
    };
    const factory = PREVIEW_MANIFEST.contracts.factory;
    return this.priced(
      {
        kind: "create",
        intentId,
        binding: this.binding(account, deadline, scope),
        slippageBps: slippage,
        to: factory,
        spender: factory,
        data: factoryInterface.encodeFunctionData("createPortfolio", [config, weights]),
        maxUsdc: budget,
        estimatedUsdc: principal,
        shares: principal * 10n ** 12n,
        rows,
        predictedVault: this.world.nextVaultAddress(intentId),
      },
      strategyFeeQuote(gross, fees.depositRate, weights),
      true,
    );
  }
  override async prepareDeposit(
    account: Address,
    address: Address,
    budgetText: string,
    slippageText: string,
  ): Promise<IndexQuote> {
    const vault = this.vaultAt(address),
      budget = await acceptedInput(parseTokenAmount(budgetText, 6)),
      slippage = await acceptedInput(parseSlippage(slippageText));
    if (vault.supply === 0n) throw new Error("Portfolio is closed or cannot be valued.");
    if (budget <= 0n) throw new Error("Enter a positive deposit.");
    if (budget > this.world.usdc) throw new Error("Your USDC balance is too low for this transaction.");
    const gross = (budget * BPS) / (BPS + slippage),
      principal = vaultPrincipal(gross, vault.depositRate);
    const whole = vault.holdings.reduce((sum, { asset, amount }) => sum + this.world.cost(asset, amount), vault.cash);
    const shares = (principal * vault.supply) / whole;
    if (shares <= 0n) throw new Error("Deposit is too small.");
    const deadline = this.deadline();
    return this.priced(
      {
        kind: "deposit",
        binding: this.binding(account, deadline),
        slippageBps: slippage,
        to: vault.address,
        spender: vault.address,
        data: vaultInterface.encodeFunctionData("depositQuote", [shares, budget, deadline]),
        maxUsdc: budget,
        estimatedUsdc: gross,
        shares,
        rows: await this.portion(vault, shares),
      },
      strategyFeeQuote(gross, vault.depositRate, vault.weights),
      true,
    );
  }
  override async prepareRedeem({
    account,
    address,
    sharesText,
    slippage: slippageText,
  }: Parameters<IndexClient["prepareRedeem"]>[0]): Promise<IndexQuote> {
    const vault = this.vaultAt(address),
      shares = await acceptedInput(parseTokenAmount(sharesText, 18)),
      slippage = await acceptedInput(parseSlippage(slippageText));
    if (!shares || shares > this.world.shares(address)) throw new Error("Enter shares within your wallet balance.");
    const gross =
      (vault.holdings.reduce((sum, { asset, amount }) => sum + this.world.proceeds(asset, amount), vault.cash) *
        shares) /
      vault.supply;
    const fees = strategyFeeQuote(gross, vault.withdrawalRate, vault.weights, shares === vault.supply),
      estimatedUsdc = gross - fees.total;
    const minimum = (estimatedUsdc * (BPS - slippage)) / BPS;
    if (minimum <= 0n) throw new Error("Redemption is too small for a USDC quote.");
    const deadline = this.deadline();
    return this.priced(
      {
        kind: "redeem",
        binding: this.binding(account, deadline),
        slippageBps: slippage,
        to: vault.address,
        data: vaultInterface.encodeFunctionData("redeemQuote", [shares, minimum, deadline]),
        maxUsdc: 0n,
        estimatedUsdc,
        shares,
        rows: await this.portion(vault, shares),
      },
      fees,
      false,
    );
  }

  override async execute({
    q,
    progress = () => {},
    isCurrent = () => true,
    observe = () => {},
  }: Parameters<IndexClient["execute"]>[0]): Promise<TransactionReceipt> {
    if (q.spender) await this.approve(q.spender, progress, isCurrent, observe);
    progress("Confirm the portfolio transaction in your wallet.");
    observe({ kind: "swap", stage: "writing" });
    await this.step(isCurrent);
    if (Number(q.binding.deadline) < Date.now() / 1000) throw new Error("Quote expired. Prepare it again.");
    if (quoteFingerprint(q) !== q.fingerprint || !q.fees) throw new Error("Quote changed. Prepare it again.");
    const hash =
      q.kind === "deposit"
        ? this.world.deposit(q.to, q.shares, q.fees)
        : q.kind === "redeem"
          ? this.world.redeem(q.to, q.shares, q.fees)
          : this.launch(q);
    observe({ kind: "swap", stage: "confirming", hash });
    progress(`Confirming ${hash}`);
    await this.step();
    // The quick buy records its own purchases.
    if (q.kind !== "deposit") await this.record(q, hash);
    progress(`Confirmed ${hash}`);
    return this.receipt(q, hash);
  }
  override async executeLaunch(
    q: IndexQuote,
    signer: Parameters<IndexClient["executeLaunch"]>[1],
    progress: (message: string) => void,
    isCurrent: () => boolean,
  ): Promise<LaunchEvidence> {
    if (q.kind !== "create" || !q.predictedVault) throw new Error("Expected an index launch quote.");
    const { hash } = await this.execute({ q, signer, progress, isCurrent });
    const evidence: LaunchEvidence = {
      share: q.predictedVault,
      vault: q.predictedVault,
      factory: PREVIEW_MANIFEST.contracts.factory,
      account: q.binding.account,
      chainId: PREVIEW_MANIFEST.chainId,
      issuanceModel: "deposit",
      hash,
      block: this.world.block,
    };
    publishLaunchEvidence({ state: "verified", evidence });
    return evidence;
  }

  private vaultAt(address: string): PreviewVault {
    const vault = this.world.vault(address);
    if (!vault) throw new Error("Unregistered portfolio.");
    return vault;
  }
  private routeFor(address: Address): IndexRoute {
    if (this.world.vault(address)) return { kind: "index", address };
    const usdc = PREVIEW_MANIFEST.settlementToken;
    const [currency0, currency1] = BigInt(address) < BigInt(usdc) ? [address, usdc] : [usdc, address];
    return { kind: "v4", pools: [{ currency0, currency1, fee: 0, tickSpacing: 200, hooks: NO_HOOK }] };
  }
  private async portion(vault: PreviewVault, shares: bigint): Promise<IndexQuote["rows"]> {
    return Promise.all(
      vault.holdings.map(async ({ asset, amount }) => ({
        token: await this.token(asset),
        route: this.routeFor(asset),
        amount: (amount * shares) / vault.supply,
      })),
    );
  }
  private deadline(): bigint {
    return BigInt(Math.floor(Date.now() / 1000) + QUOTE_SECONDS);
  }
  private binding(account: Address, deadline: bigint, scope?: string): IndexQuote["binding"] {
    return {
      account,
      chainId: PREVIEW_MANIFEST.chainId,
      factory: PREVIEW_MANIFEST.contracts.factory,
      block: this.world.block,
      deadline,
      manifestHash: hashValue(PREVIEW_MANIFEST),
      ...(scope && { scope }),
    };
  }
  /** Adds the fees, including those a vault inside the basket charges, and seals the quote. */
  private priced(
    terms: Omit<IndexQuote, "fingerprint" | "fees">,
    fees: NonNullable<IndexQuote["fees"]>,
    buying: boolean,
  ): IndexQuote {
    const childFees = terms.rows.reduce((sum, { token, amount }) => {
      const value = this.world.value(token.address, amount);
      return (
        sum +
        (buying ? this.world.cost(token.address, amount) - value : value - this.world.proceeds(token.address, amount))
      );
    }, 0n);
    const nested = nestedVaultFees(fees, childFees, buying);
    const quote = { ...terms, fees, nestedFees: nested.kind === "some" ? nested.value : undefined };
    return { ...quote, fingerprint: quoteFingerprint(quote) };
  }

  private async step(isCurrent: () => boolean = () => true): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.stepMs));
    if (!isCurrent()) throw new Error("Wallet account or network changed. Prepare the quote again.");
  }
  private async approve(
    spender: Address,
    progress: (message: string) => void,
    isCurrent: () => boolean,
    observe: (p: QuickBuyProgress) => void,
  ): Promise<void> {
    if (this.world.approved(spender)) return;
    progress("Approve the USDC limit in your wallet.");
    observe({ kind: "approval", stage: "approving" });
    await this.step(isCurrent);
    const hash = this.world.approve(spender);
    progress(`Confirming USDC approval ${hash}`);
    observe({ kind: "approval", stage: "approval_confirming", hash });
    await this.step(isCurrent);
    observe({ kind: "approval", stage: "success", hash, transactionStatus: "confirmed" });
  }
  private launch(q: IndexQuote): string {
    if (q.kind !== "create" || !q.predictedVault || !q.fees?.strategy)
      throw new Error("Expected an index launch quote.");
    const [config] = factoryInterface.decodeFunctionData("createPortfolio", q.data);
    const metadataURI: string = config.metadataURI;
    return this.world.create(
      {
        address: q.predictedVault,
        name: config.name,
        symbol: config.symbol,
        metadataURI,
        creator: q.binding.account,
        image: metadataURI.startsWith(inlineMetadata)
          ? metadataImage(decodeURIComponent(metadataURI.slice(inlineMetadata.length)))
          : undefined,
        createdAt: Math.floor(Date.now() / 1000),
        supply: q.shares,
        cash: q.fees.accumulation,
        volume24h: q.fees.gross,
        holdings: q.rows.map((row) => ({ asset: row.token.address, amount: row.amount })),
        depositRate: config.fees.depositRate,
        withdrawalRate: config.fees.withdrawalRate,
        weights: q.fees.strategy.weights,
      },
      q.fees.gross,
    );
  }
  private async record(q: IndexQuote, hash: string): Promise<void> {
    const scope = await acceptedInput(await activityScope(this, q.binding.account));
    upsertActivity(activityKey(scope), {
      hash,
      kind: q.kind,
      status: "confirmed",
      tracked: true,
      at: Date.now(),
      block: this.world.block.number,
      marketToken: q.predictedVault ?? q.to,
    });
  }
  private receipt(q: IndexQuote, hash: string): TransactionReceipt {
    const { number: blockNumber, hash: blockHash } = this.world.block;
    const event =
      q.kind === "deposit" && q.fees
        ? vaultInterface.encodeEventLog("Deposited", [
            q.binding.account,
            q.shares,
            q.fees.gross,
            q.rows.map((row) => row.amount),
          ])
        : undefined;
    const logs = event
      ? [
          {
            address: q.to,
            topics: event.topics,
            data: event.data,
            index: 0,
            blockNumber,
            blockHash,
            transactionHash: hash,
            transactionIndex: 0,
            removed: false,
          },
        ]
      : [];
    return new TransactionReceipt(
      {
        to: q.to,
        from: q.binding.account,
        contractAddress: null,
        hash,
        index: 0,
        blockHash,
        blockNumber,
        logs,
        logsBloom: ZeroHash,
        gasUsed: 0n,
        cumulativeGasUsed: 0n,
        gasPrice: 0n,
        type: 2,
        status: 1,
        root: null,
      },
      this.provider,
    );
  }
}
