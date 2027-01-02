import { indexedVault } from "../../../../packages/fusion-read/src/indexDeployment";
import { type Option, err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, JsonRpcProvider, type Signer, type TransactionReceipt, type TransactionRequest } from "ethers";
import { verifyVaultWiring } from "../../../../packages/fusion-read/src/vaultWiring";
import { readVaultRoute, VAULT_EXECUTION_ABI } from "../../../../packages/fusion-read/src/vaultRoutes";
import { ANVIL_CHAIN_ID } from "../../config/constants";
import { EXECUTOR_ABI } from "../live/abi";
import { trackedOutcome } from "../live/recovery";
import { trackedValue } from "../live/stepFailure";
import { vaultReview } from "../live/vaultReview";
import type { Address, BlockRef, QuickBuyProgress, TokenMeta } from "../live/types";
import { type InputFailure, hashValue, sameAddress } from "../live/units";
import { BASE_POOL_MANAGER, type SpotRatio } from "../live/valuation";
import { FACTORY_INTERFACES, FEE_VAULT_ABI, INDEX_ERC20_ABI, INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "./abi";
import { IndexReadCache } from "./readCache";
import { requestSimulation } from "./requestSimulation";
import type { IndexCreateInput, IndexDeployment, IndexMarket, IndexQuote, IndexRoute } from "./types";

import type { PricedRoute } from "./assetPricing";
import { findRoute, quoteCost, quoteProceeds, readRatio } from "./assetPricing";
import { quoteLaunch } from "./launchQuote";
import { readMarket } from "./marketRead";
import type { ClankerPaths } from "./clankerPaths";
import type { QuoteContext } from "./quoteContext";
import type { QuoteFailure, Submittable } from "./quoteReview";
import { checkFunding, checkQuote, refuseReview, verifyCall } from "./quoteReview";
import { prepareSubmission, simulateSubmission } from "./quoteSubmission";
import { acceptedInput, quoteFingerprint } from "./quoteTerms";
import { quoteDeposit, quoteRedeem } from "./tradeQuote";
const V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const V3_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const WETH = "0x4200000000000000000000000000000000000006";
// Keep independent reads in small RPC batches and return vault order even if calls finish out of order.
async function readBasket<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const batchSize = 4;
  const results: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    results.push(...(await Promise.all(items.slice(start, start + batchSize).map(read))));
  }
  return results;
}
/** An earlier factory takes no launches. Its preview may be out of date, and the simulation serves only the active
 * deployment, so its vaults must stay tradable without either proof. */
export function earlierVaultClient(
  deployment: Extract<IndexDeployment, { executionVersion: 5 }>,
  provider: JsonRpcProvider,
): IndexClient {
  return new IndexClient({ ...deployment, routePolicyVersion: undefined, preview: undefined }, provider);
}
type WiringFailure = InputFailure<"WIRING_MISMATCH" | "WRONG_SETTLEMENT" | "WRONG_EXECUTOR">;
type TokenFailure = InputFailure<"NO_TOKEN" | "UNSUPPORTED_DECIMALS">;

export class IndexClient {
  // A recomputed public fingerprint cannot turn an edited quote into a new signing authorization.
  // Reloads recover mined calls via the journal or prepare a fresh review from the draft.
  private readonly preparedFingerprints = new WeakMap<IndexQuote, string>();
  private readonly tokenReads = new IndexReadCache<TokenMeta>(512);
  private readonly ratioReads = new IndexReadCache<Option<SpotRatio>>(512);
  private readonly wiringReads = new IndexReadCache<void>(4);
  private readKey(block: BlockRef, identity: unknown): string {
    return hashValue([this.manifest, block.number, block.hash, identity]);
  }
  constructor(
    readonly manifest: IndexDeployment,
    readonly provider: JsonRpcProvider,
    private readonly simulate: typeof requestSimulation = requestSimulation,
  ) {}
  private get context(): QuoteContext {
    return {
      client: this,
      indexed: this.indexed,
      feeEnabled: this.feeEnabled,
      creationInterface: this.creationInterface,
      creationPricing: this.creationPricing,
      simulate: this.simulate,
      vault: (address) => this.vault(address),
      independent: (items, read) => this.independent(items, read),
      feeRoute: (address, block) => this.feeRoute(address, block),
      callAt: (tx, block) => this.callAt(tx, block),
      quoteDeadline: (block) => this.quoteDeadline(block),
      quote: (value) => this.quote(value),
    };
  }
  private get feeEnabled() {
    return this.manifest.executionVersion !== 2;
  }
  private get indexed() {
    return indexedVault(this.manifest);
  }
  private get creationInterface() {
    return FACTORY_INTERFACES[this.manifest.executionVersion];
  }
  private vault(address: Address) {
    const abi = this.feeEnabled ? FEE_VAULT_ABI : INDEX_VAULT_ABI;
    return new Contract(address, abi, this.provider);
  }
  async block(): Promise<BlockRef> {
    const b = await this.provider.getBlock("latest");
    if (!b?.hash) return acceptedInput(err({ code: "NO_BLOCK", message: "Chain block is unavailable." }));
    return { number: b.number, hash: b.hash, timestamp: b.timestamp };
  }
  private async quoteDeadline(block: BlockRef): Promise<bigint> {
    // A local Anvil fork only advances the canonical timestamp when it mines.
    // The approval can mine at the pending timestamp after a long idle period.
    if (this.feeEnabled && this.manifest.chainId === ANVIL_CHAIN_ID) {
      const pending = await this.provider.getBlock("pending");
      if (pending) return BigInt(Math.max(block.timestamp, pending.timestamp) + 300);
    }
    return BigInt(block.timestamp + 300);
  }
  async validate(block: BlockRef): Promise<void> {
    if ((await this.provider.getNetwork()).chainId !== BigInt(this.manifest.chainId))
      return acceptedInput(err({ code: "WRONG_CHAIN", message: "Wrong chain for this deployment." }));
    await this.wiringReads.read(this.readKey(block, "wiring"), async () =>
      acceptedInput(await this.validateWiring(block)),
    );
    await this.unchanged(block);
  }
  private async validateWiring(block: BlockRef): Promise<Result<void, WiringFailure>> {
    if (this.indexed) {
      await verifyVaultWiring(this.provider, this.indexed, block.number);
      return ok(undefined);
    }
    const f = new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider),
      at = { blockTag: block.number };
    const [model, version, implementation, quote, executor] = await Promise.all([
      f.issuanceModel(at),
      f.executionVersion(at),
      f.implementation(at),
      f.settlementToken(at),
      f.executor(at),
    ]);
    if (
      model !== this.manifest.issuanceModel ||
      version !== BigInt(this.manifest.executionVersion) ||
      !sameAddress(implementation, this.manifest.contracts.implementation) ||
      !sameAddress(quote, this.manifest.settlementToken) ||
      !sameAddress(executor, this.manifest.contracts.executor)
    )
      return err({ code: "WIRING_MISMATCH", message: "Index deployment wiring mismatch." });
    if (this.feeEnabled) {
      const market = new Contract(executor, VAULT_EXECUTION_ABI, this.provider);
      if (!sameAddress(await market.settlementToken(at), quote))
        return err({ code: "WRONG_SETTLEMENT", message: "Unexpected vault execution asset." });
      return ok(undefined);
    }
    const e = new Contract(executor, EXECUTOR_ABI, this.provider);
    const [manager, factory, router, weth] = await Promise.all([
      e.manager(at),
      e.v3Factory(at),
      e.v3Router(at),
      e.weth(at),
    ]);
    if (
      !sameAddress(manager, BASE_POOL_MANAGER) ||
      !sameAddress(factory, V3_FACTORY) ||
      !sameAddress(router, V3_ROUTER) ||
      !sameAddress(weth, WETH)
    )
      return err({ code: "WRONG_EXECUTOR", message: "Unexpected route executor." });
    await this.unchanged(block);
    return ok(undefined);
  }
  async unchanged(block: BlockRef): Promise<void> {
    if ((await this.provider.getBlock(block.number))?.hash !== block.hash) {
      // Number-tagged RPC reads may have observed the replacement block. Do not
      // reuse them if the original hash later becomes canonical again.
      this.tokenReads.clear();
      this.ratioReads.clear();
      this.wiringReads.clear();
      return acceptedInput(err({ code: "CHAIN_CHANGED", message: "Chain snapshot changed. Refresh the quote." }));
    }
  }
  async token(address: Address, block: BlockRef, registered?: Omit<TokenMeta, "address">): Promise<TokenMeta> {
    // Keep the code check at the quote block. A complete indexed record
    // saves three metadata calls without changing the legacy cache.
    if (registered) return acceptedInput(await this.readToken(address, block, registered));
    return this.tokenReads.read(this.readKey(block, address.toLowerCase()), async () =>
      acceptedInput(await this.readToken(address, block)),
    );
  }
  private async readToken(
    address: Address,
    block: BlockRef,
    registered?: Omit<TokenMeta, "address">,
  ): Promise<Result<TokenMeta, TokenFailure>> {
    if ((await this.provider.getCode(address, block.number)) === "0x")
      return err({ code: "NO_TOKEN", message: `No token at ${address}.` });
    if (registered)
      return ok({
        address,
        name: registered.name.slice(0, 200),
        symbol: registered.symbol.slice(0, 80),
        decimals: registered.decimals,
      });
    const t = new Contract(address, INDEX_ERC20_ABI, this.provider),
      at = { blockTag: block.number };
    const [name, symbol, decimals] = await Promise.all([t.name(at), t.symbol(at), t.decimals(at)]);
    if (decimals < 0n || decimals > 18n)
      return err({ code: "UNSUPPORTED_DECIMALS", message: "Token decimals are unsupported." });
    return ok({
      address,
      name: String(name).slice(0, 200),
      symbol: String(symbol).slice(0, 80),
      decimals: Number(decimals),
    });
  }
  async isPreviousPortfolio(token: Address, block: BlockRef, factories: readonly Address[]) {
    const registered = await Promise.all(
      factories.map((factory) =>
        new Contract(factory, INDEX_FACTORY_ABI, this.provider).isVault(token, { blockTag: block.number }),
      ),
    );
    return registered.some((value) => value === true);
  }
  // Bound independent basket reads by default. The fork seeder overrides this
  // dispatch point with scheduling at the individual pinned RPC boundary.
  protected async independent<T, U>(items: readonly T[], read: (item: T) => Promise<U>): Promise<U[]> {
    return readBasket(items, read);
  }

  protected feeRoute(address: Address, block: BlockRef) {
    const { contracts, settlementToken } = this.manifest;
    return readVaultRoute(this.provider, contracts.factory, contracts.executor, settlementToken, address, block);
  }
  async route(address: Address, block: BlockRef): Promise<PricedRoute> {
    return acceptedInput(await findRoute(this.context, address, block));
  }
  async ratio(address: Address, route: IndexRoute, block: BlockRef): Promise<SpotRatio | undefined> {
    const ratio = await this.ratioReads.read(
      this.readKey(block, [address.toLowerCase(), route]),
      () => readRatio(this.context, address, route, block),
      (value) => value.kind === "some",
    );
    return ratio.kind === "some" ? ratio.value : undefined;
  }
  /** Runs stock quotes and the final simulation on the state of `block`. A subclass may choose the block they run in. */
  protected callAt(tx: TransactionRequest, block: BlockRef): Promise<string> {
    return this.provider.call({ ...tx, blockTag: block.number });
  }
  async cost(address: Address, route: IndexRoute, amount: bigint, block: BlockRef): Promise<bigint> {
    return acceptedInput(await quoteCost({ ctx: this.context, address, route, amount, block }));
  }
  private quote(value: Omit<IndexQuote, "fingerprint">): IndexQuote {
    const quote = { ...value, fingerprint: quoteFingerprint(value) };
    if (this.indexed) this.preparedFingerprints.set(quote, quote.fingerprint);
    return quote;
  }
  protected get creationPricing(): "round-trip" | "funded" {
    return "round-trip";
  }

  async prepareCreate(account: Address, input: IndexCreateInput, clankerPaths?: ClankerPaths): Promise<IndexQuote> {
    return acceptedInput(await quoteLaunch(this.context, account, input, clankerPaths));
  }
  async market(address: Address, account?: Address, supplied?: BlockRef, allowChildren = true): Promise<IndexMarket> {
    return acceptedInput(await readMarket({ ctx: this.context, address, account, supplied, allowChildren }));
  }
  async prepareDeposit(account: Address, address: Address, budgetText: string, slippage: string): Promise<IndexQuote> {
    return acceptedInput(await quoteDeposit(this.context, { account, address, amount: budgetText, slippage }));
  }
  async proceeds(address: Address, route: IndexRoute, amount: bigint, block: BlockRef) {
    return quoteProceeds({ ctx: this.context, address, route, amount, block });
  }
  async prepareRedeem({
    account,
    address,
    sharesText,
    slippage,
    inKind = false,
  }: {
    account: Address;
    address: Address;
    sharesText: string;
    slippage: string;
    inKind?: boolean;
  }): Promise<IndexQuote> {
    return acceptedInput(await quoteRedeem(this.context, { account, address, amount: sharesText, slippage }, inKind));
  }
  /** The current block, once the quote is still unedited, in time and on the wallet's own chain. */
  async checkQuote(
    q: IndexQuote,
    signer: Signer,
    mode: "sign" | "recover" = "sign",
  ): Promise<Result<BlockRef, QuoteFailure>> {
    return checkQuote(this.context, q, signer, mode);
  }
  async execute({
    q,
    signer,
    progress = () => {},
    isCurrent = () => true,
    observe = () => {},
  }: {
    q: IndexQuote;
    signer: Signer;
    progress?: (message: string) => void;
    isCurrent?: (scope?: string) => boolean;
    observe?: (p: QuickBuyProgress) => void;
  }): Promise<TransactionReceipt> {
    return (await this.submit({ q, signer, progress, isCurrent, observe })).receipt;
  }
  async executeLaunch(q: IndexQuote, signer: Signer, progress: (message: string) => void, isCurrent: () => boolean) {
    if (q.kind !== "create")
      return acceptedInput(err({ code: "EXPECTED_LAUNCH", message: "Expected an index launch quote." }));
    const { evidence } = await this.submit({ q, signer, progress, isCurrent, observe: () => {} });
    if (!evidence)
      return acceptedInput(err({ code: "MISSING_EVIDENCE", message: "Missing verified launch evidence." }));
    return evidence;
  }
  private async submit({
    q,
    signer,
    progress,
    isCurrent,
    observe,
  }: {
    q: IndexQuote;
    signer: Signer;
    progress: (message: string) => void;
    isCurrent: (scope?: string) => boolean;
    observe: (p: QuickBuyProgress) => void;
  }) {
    const { indexed } = this;
    const preparedFingerprint = this.preparedFingerprints.get(q);
    if (indexed) q = structuredClone(q);
    const current = (scope?: string): Result<void, { code: "WALLET_CHANGED"; message: string }> => {
      if ((scope && q.binding.scope && scope !== q.binding.scope) || !isCurrent(scope))
        return err({ code: "WALLET_CHANGED", message: "Wallet account or network changed. Prepare the quote again." });
      return ok(undefined);
    };
    await acceptedInput(current());
    if (q.kind === "create" || indexed) {
      await acceptedInput(await this.checkQuote(q, signer, "recover"));
      await acceptedInput(verifyCall(this.context, q));
      await acceptedInput(current());
    }
    const base = {
      account: q.binding.account,
      block: q.binding.block,
      expiresAt: Number(q.binding.deadline),
      review: q.fingerprint,
    };
    const tx = { from: q.binding.account, to: q.to, data: q.data, value: 0n };
    // `trackedOutcome` signs unless these two callbacks reject, so a refusal has to reject here.
    const prepare = async () => {
      const edited = indexed && q.fingerprint !== preparedFingerprint;
      const { block, gasLimit, beforeSign } = await acceptedInput(
        edited
          ? refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.")
          : await prepareSubmission(this.context, { q, signer, progress, current, observe }),
      );
      return { block, gasLimit, beforeSign: async () => acceptedInput(await beforeSign()) };
    };
    // Recover launches and indexed trades first, even if the allowance was spent or the review expired.
    const ready = q.kind === "create" || indexed ? undefined : await prepare();
    const tracked = await trackedOutcome({
      reader: this,
      intent: {
        ...base,
        step: q.kind,
        call: tx,
        block: ready?.block ?? base.block,
        intentId: q.intentId,
        ...(indexed && { terms: await acceptedInput(vaultReview(q)) }),
        ...(q.predictedVault && { launch: { vault: q.predictedVault, share: q.predictedVault } }),
      },
      signer,
      progress: (p) => {
        if (p.message || p.hash) progress(p.message ?? "Confirming " + p.hash);
        observe({ ...p, kind: "swap" });
      },
      checkCurrent: current,
      gasLimit: ready?.gasLimit,
      beforeSign: ready?.beforeSign,
      prepare: ready ? undefined : prepare,
    });
    const outcome = await trackedValue(tracked);
    await acceptedInput(current());
    progress(`Confirmed ${outcome.receipt.hash}`);
    return outcome;
  }

  /** The caller already approved the cap. Only the exact validated indexed quote at
   * the unchanged fork head may reuse its original economic simulation. */
  protected async prepareFundedForkCall(
    original: IndexQuote,
    signer: Signer,
  ): Promise<Submittable<{ from: Address; to: Address; data: string; value: bigint; gasLimit: bigint }>> {
    if (
      this.manifest.chainId !== ANVIL_CHAIN_ID ||
      !this.indexed ||
      this.preparedFingerprints.get(original) !== original.fingerprint ||
      !original.settlement
    )
      return refuseReview("LOCAL_QUOTE_REQUIRED", "Expected an unmodified local vault quote.");
    const q = structuredClone(original);
    const funded = await this.checkQuote(q, signer);
    if (funded.kind === "error") return funded;
    const verified = verifyCall(this.context, q);
    if (verified.kind === "error") return verified;
    const sameHead = funded.value.hash === q.binding.block.hash;
    const covered = sameHead ? await checkFunding(this.context, q, signer, funded.value) : ok(false);
    if (covered.kind === "error") return covered;
    if (!covered.value) return refuseReview("FORK_CHANGED", "Fork head or allowance changed before submission.");
    const ready = await simulateSubmission(this.context, {
      q,
      signer,
      funded: funded.value,
      progress: () => {},
      current: () => ok(undefined),
      observe: () => {},
    });
    if (ready.kind === "error") return ready;
    const signable = await ready.value.beforeSign();
    if (signable.kind === "error") return signable;
    return ok({ from: q.binding.account, to: q.to, data: q.data, value: 0n, gasLimit: ready.value.gasLimit });
  }
}

export { WalletForkError } from "./quoteReview";
export { acceptedInput, normalizePicks, parseSlippage, quoteFingerprint, creationMatches } from "./quoteTerms";
