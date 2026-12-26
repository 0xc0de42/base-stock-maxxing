import { err, ok, type NestedSimulation, type Result } from "@fusion/catalog-contracts";
import { ANVIL_CHAIN_ID } from "../../config/constants";
import { checkEnvelope, checkInvocation, type OrderedCall } from "./orderedQuote";
import { requestSimulation, simulationReasons } from "./requestSimulation";
import type { ChildSettlement } from "./types";
import { IndexReadCache } from "./readCache";
import { journalScope, type ScopeFailure } from "../live/journal";
import { trackedOutcome, trackedTransaction } from "../live/recovery";
import { trackedValue } from "../live/stepFailure";
import { previewStrategyFees, strategyReview, validWeights } from "../live/strategyReview";
import type { QuickBuyProgress } from "../live/types";
import { requireConstituentAtSnapshot } from "../live/constituentAvailability";
import { isForkMetadataUri } from "./identity";
import {
  Contract,
  Interface,
  JsonRpcProvider,
  formatUnits,
  hexlify,
  randomBytes,
  solidityPacked,
  type Provider,
  type Signer,
  type TransactionReceipt,
  type TransactionRequest,
} from "ethers";
import {
  FEE_VAULT_ABI,
  FEE_VAULT_FACTORY_ABI,
  INDEX_ERC20_ABI,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
  STRATEGY_FACTORY_ABI,
  STRATEGY_VAULT_ABI,
} from "./abi";
import type {
  IndexCreateInput,
  IndexDeployment,
  IndexFeeQuote,
  IndexMarket,
  IndexQuote,
  IndexRoute,
  StrategySettlement,
  StrategyWeights,
} from "./types";
import {
  readVaultRoute,
  VAULT_EXECUTION_ABI,
  vaultMarketRatio,
} from "../../../../packages/fusion-read/src/vaultRoutes";
import { verifyStrategyWiring } from "../../../../packages/fusion-read/src/strategyWiring";
import {
  nestedVaultFees,
  strategyFeeQuote,
  vaultFeeConfig,
  vaultFeeQuote,
  vaultGross,
  vaultPrincipal,
  type VaultFeePolicy,
} from "./feePolicy";
import { VAULT_FIRST_PURCHASE_RAW, type VaultFeeInput } from "./vaultFees";
import { previewBasket, type PreviewFailure } from "./basketPreview";
import { checkBasketWeights, type BasketLeg, type SizingFailure } from "./basketSizing";
import { checkStrategyLiquidity } from "./strategyLiquidity";
import type { Address, BlockRef, ExecutionRoute, TokenMeta } from "../live/types";
import {
  asAddress,
  errorMessage,
  hashValue,
  parseAddress,
  parseTokenAmount,
  sameAddress,
  type AmountFailure,
  type InputFailure,
} from "../live/units";
import { decodeExecutionRoute, encodeExecutionRoute } from "../live/executionRoutes";
import {
  discoverV3BasketRoutes,
  quoteV3BasketCandidates,
  BASKET_V3_QUOTER,
  type BasketRouteFailure,
} from "../live/basketRoutes";
import {
  BASE_POOL_MANAGER,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
  type SpotRatio,
} from "../live/valuation";
import { BASE_V4_QUOTER, quoteV4BasketExactOutput } from "../live/v4BasketQuote";
import { EXECUTOR_ABI } from "../live/abi";
import nativeAbi from "../live/venues/clanker-route-abis.json";

const BPS = 10000n;
const NATIVE_FACTORY = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const NATIVE_HOOK = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const V3_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const WETH = "0x4200000000000000000000000000000000000006";
const factoryInterface = new Interface(INDEX_FACTORY_ABI),
  vaultInterface = new Interface(INDEX_VAULT_ABI);
const feeFactoryInterface = new Interface(FEE_VAULT_FACTORY_ABI);
const strategyFactoryInterface = new Interface(STRATEGY_FACTORY_ABI);
const AERO_QUOTER = "0x1dDfeC5058180C207F55BB77D95AcDd0d8227868";
const AERO_QUOTES = new Interface([
  "function quoteExactInputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
  "function quoteExactOutputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
]);
function typedRoute(route: IndexRoute): ExecutionRoute {
  if (route.kind !== "v3" && route.kind !== "v4")
    throw new Error("Route is not supported by the legacy index executor.");
  return route;
}
/** The client's methods still reject with a message. A refused input or review stops them here, before they go on.
 * Only the `reportedCodes` stay on the error, because the demo's runner reports the code of an error that has one.
 * A wallet on another fork rejects with its `WalletForkError`, which the launch review reads. */
export function acceptedInput<T>(input: Result<T, InputFailure<string> & { fork?: WalletForkError }>): T {
  if (input.kind === "ok") return input.value;
  const { code, message, fork } = input.error;
  throw fork ?? (reportedCodes.has(code) ? Object.assign(new Error(message), { code }) : new Error(message));
}
const reportedCodes: ReadonlySet<string> = new Set<
  "CHANGED_TERMS" | "INVALID_VAULT_FEES" | SizingFailure["code"] | PreviewFailure["code"]
>([
  "CHANGED_TERMS",
  "INVALID_VAULT_FEES",
  "ZERO_QUANTITY",
  "WEIGHT_DRIFT",
  "UNAVAILABLE",
  "INVALID",
  "PURCHASE",
  "DEPOSIT",
  "SALE",
  "SLIPPAGE",
]);
/** Why a quote no longer belongs to this wallet, deployment or chain. The message is the text the visitor sees.
 * A failed read of the app's own chain is not one of these: it still rejects with its own error. */
type QuoteFailure =
  | ScopeFailure
  | InputFailure<"QUOTE_CHANGED" | "WALLET_CHANGED" | "DEPLOYMENT_CHANGED" | "QUOTE_EXPIRED" | "CHAIN_ADVANCED">
  | WalletForkFailure;
interface WalletForkFailure extends InputFailure<"WALLET_FORK"> {
  fork: WalletForkError;
  /** What the wallet threw when it could not be reached. */
  cause?: unknown;
}
/** Why a reviewed quote must not be approved or signed. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
interface ReviewFailure extends InputFailure<
  | "DEPLOYMENT_MISMATCH"
  | "REVIEW_INCOMPLETE"
  | "UNREADABLE_CALL"
  | "CALL_MISMATCH"
  | "INSUFFICIENT_USDC"
  | "SIMULATION_FAILED"
  | "CHANGED_TERMS"
  | "AMOUNTS_CHANGED"
  | "QUOTE_CHANGED"
  | "VAULT_CHANGED"
  | "APPROVAL_REFUSED"
  | "APPROVAL_UNCONFIRMED"
  | "BEHIND_APPROVAL"
  | "ALLOWANCE_TOO_LOW"
  | "LOCAL_QUOTE_REQUIRED"
  | "FORK_CHANGED"
> {
  /** What ethers threw, for `UNREADABLE_CALL`. */
  cause?: unknown;
}
type Reviewed<T = void> = Result<T, ReviewFailure>;
/** The outcome of a step between the review and the wallet's prompt. */
type Submittable<T = void> = Result<T, QuoteFailure | ReviewFailure>;
interface ReadyCall {
  block: BlockRef;
  gasLimit: bigint;
  /** The last check before the wallet is asked to sign. Nothing may be signed after a refusal. */
  beforeSign(): Promise<Submittable>;
}
function refuseReview(code: ReviewFailure["code"], message: string): Reviewed<never> {
  return err({ code, message });
}
function refuseAllowance(): Reviewed<never> {
  return refuseReview("ALLOWANCE_TOO_LOW", "Approval did not establish the reviewed allowance.");
}
function decodeCall(
  abi: Interface,
  method: string,
  data: string,
): Reviewed<ReturnType<Interface["decodeFunctionData"]>> {
  try {
    return ok(abi.decodeFunctionData(method, data));
  } catch (cause) {
    return err({ code: "UNREADABLE_CALL", message: errorMessage(cause), cause });
  }
}
export function parseSlippage(text: string): Result<bigint, AmountFailure | InputFailure<"SLIPPAGE_OUT_OF_RANGE">> {
  const slippage = parseTokenAmount(text, 2);
  if (slippage.kind === "ok" && (slippage.value < 1n || slippage.value > 1000n))
    return err({ code: "SLIPPAGE_OUT_OF_RANGE", message: "Slippage must be between 0.01% and 10%." });
  return slippage;
}
type PicksFailure =
  AmountFailure | InputFailure<"INVALID_ADDRESS" | "ASSET_COUNT" | "WEIGHTS_NOT_WHOLE" | "DUPLICATE_ASSET">;
export function normalizePicks(
  picks: IndexCreateInput["picks"],
): Result<Array<{ address: Address; weight: bigint }>, PicksFailure> {
  if (picks.length < 1 || picks.length > 10)
    return err({ code: "ASSET_COUNT", message: "Choose one to ten basket assets." });
  const rows: Array<{ address: Address; weight: bigint }> = [];
  for (const pick of picks) {
    const address = parseAddress(pick.address);
    if (address.kind === "error") return address;
    const weight = parseTokenAmount(pick.weight, 2);
    if (weight.kind === "error") return weight;
    rows.push({ address: address.value, weight: weight.value });
  }
  if (rows.some((r) => r.weight <= 0n) || rows.reduce((n, r) => n + r.weight, 0n) !== BPS)
    return err({ code: "WEIGHTS_NOT_WHOLE", message: "Positive basket weights must total 100%." });
  if (new Set(rows.map((r) => r.address.toLowerCase())).size !== rows.length)
    return err({ code: "DUPLICATE_ASSET", message: "Choose each basket asset once." });
  return ok(rows.sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)));
}
/** What a person asked to launch, in the units and order the factory takes. */
interface LaunchTerms {
  metadataURI: string;
  picks: Array<{ address: Address; weight: bigint }>;
  budget: bigint;
  slip: bigint;
  /** Absent for a version 2 deployment, which has no vault fees. */
  policy?: VaultFeePolicy;
  /** Present for a version 6 deployment only. */
  weights?: StrategyWeights;
}
type LaunchFailure =
  | PicksFailure
  | InputFailure<
      | "INVALID_NAME"
      | "UNSUPPORTED_METADATA"
      | "METADATA_TOO_LONG"
      | "SLIPPAGE_OUT_OF_RANGE"
      | "FIRST_PURCHASE_CHANGED"
      | "FEES_OUT_OF_RANGE"
      | "INVALID_VAULT_FEES"
      | "BUDGET_NOT_POSITIVE"
    >;
/** The rules for a launch that need no chain read. The message is the text the visitor sees. */
function checkLaunchTerms(manifest: IndexDeployment, input: IndexCreateInput): Result<LaunchTerms, LaunchFailure> {
  const feeEnabled = manifest.executionVersion !== 2;
  if (!input.name.trim() || input.name.length > 50 || !input.symbol.trim() || input.symbol.length > 25)
    return err({
      code: "INVALID_NAME",
      message: "Enter a name up to 50 characters and symbol up to 25 characters.",
    });
  const metadataURI =
    input.metadataURI ??
    "data:application/json," +
      encodeURIComponent(
        JSON.stringify({
          name: input.name.trim(),
          symbol: input.symbol.trim(),
          description: input.description.trim(),
        }),
      );
  if (
    !/^(data:application\/json,|https:\/\/|ipfs:\/\/)/.test(metadataURI) &&
    !isForkMetadataUri(metadataURI, manifest.chainId)
  )
    return err({ code: "UNSUPPORTED_METADATA", message: "Unsupported metadata URI." });
  if (new TextEncoder().encode(metadataURI).length > 2048)
    return err({
      code: "METADATA_TOO_LONG",
      message: "Identity metadata is too long to store inline. Use a published image URL and shorten the description.",
    });
  const picks = normalizePicks(input.picks);
  if (picks.kind === "error") return picks;
  const budget = parseTokenAmount(input.budgetUsdc, 6);
  if (budget.kind === "error") return budget;
  const slip = parseSlippage(input.slippagePercent);
  if (slip.kind === "error") return slip;
  if (
    feeEnabled &&
    (budget.value !== VAULT_FIRST_PURCHASE_RAW.budget || slip.value !== VAULT_FIRST_PURCHASE_RAW.slippageBps)
  )
    return err({
      code: "FIRST_PURCHASE_CHANGED",
      message: "Review the fixed first purchase before launching this vault.",
    });
  const fees = feeEnabled ? vaultFeeConfig(input.fees) : ok(undefined);
  if (fees.kind === "error") return fees;
  const policy = fees.value;
  const weights = input.fees?.weights;
  if (
    manifest.executionVersion === 6
      ? !validWeights(weights) || BigInt(weights[0]) !== policy?.accumulationBps
      : weights !== undefined
  )
    return err({ code: "INVALID_VAULT_FEES", message: "The reviewed fee weights do not match this deployment." });
  if (budget.value <= 0n) return err({ code: "BUDGET_NOT_POSITIVE", message: "Enter a positive USDC backing budget." });
  return ok({ metadataURI, picks: picks.value, budget: budget.value, slip: slip.value, policy, weights });
}
type Holding = IndexMarket["holdings"][number];
/** Why an address is not a portfolio this deployment can show or trade. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type MarketFailure = InputFailure<"UNREGISTERED_PORTFOLIO" | "PORTFOLIO_MISMATCH" | "NESTED_TOO_DEEP">;
/** How USDC reaches an asset, and its pool price: asset units for each USDC unit. */
interface PricedRoute {
  route: IndexRoute;
  ratio: SpotRatio;
}
/** Why an asset can't be bought with USDC for a basket. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type AssetFailure =
  BasketRouteFailure | InputFailure<"NOT_A_LEAF" | "NO_ROUTE" | "NO_PRICE" | "DEPOSIT_TOO_SMALL" | "NO_QUOTE">;
/** Why a basket can't be launched as asked. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type LaunchQuoteFailure =
  LaunchFailure | ScopeFailure | AssetFailure | SizingFailure | PreviewFailure | InputFailure<"OVER_BUDGET">;
/** What the basket of a launch costs before the vault's own fee, and the terms of the vaults it buys. */
interface BasketCost {
  principal: bigint;
  childTotal: bigint;
  children: ChildSettlement[];
  /** The settlement a simulation proved, when the basket's trades share liquidity. */
  ordered: StrategySettlement["ordered"];
}
/** What a person typed to buy or sell shares of one portfolio. `amount` is USDC for a deposit and shares for a sale. */
interface TradeInput {
  account: Address;
  address: Address;
  amount: string;
  slippage: string;
}
type TradeFailure =
  | AmountFailure
  | InputFailure<
      | "PORTFOLIO_UNAVAILABLE"
      | "SLIPPAGE_OUT_OF_RANGE"
      | "DEPOSIT_NOT_POSITIVE"
      | "DEPOSIT_TOO_SMALL"
      | "OVER_LIMIT"
      | "SHARES_OUT_OF_RANGE"
      | "USDC_ONLY"
      | "REDEMPTION_TOO_SMALL"
    >;
/** A quote to review, or why there is none. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type Quoted = Result<IndexQuote, TradeFailure>;
function refuseTrade(code: TradeFailure["code"], message: string): Quoted {
  return err({ code, message });
}
export function quoteFingerprint(quote: Omit<IndexQuote, "fingerprint"> | IndexQuote): string {
  const { fingerprint: _ignored, ...rest } = quote as IndexQuote;
  return hashValue(rest);
}

/** L4 must check both rates against the signed call. The first fee alone cannot prove the withdrawal rate. */
export function strategyCreationMatches(quote: IndexQuote, selected: VaultFeeInput): boolean {
  if (
    quote.kind !== "create" ||
    !quote.fees?.strategy ||
    !validWeights(selected?.weights) ||
    typeof selected.depositPercent !== "string" ||
    typeof selected.withdrawalPercent !== "string" ||
    typeof selected.accumulationPercent !== "string"
  )
    return false;
  const fees = vaultFeeConfig(selected);
  if (fees.kind === "error") return false;
  const policy = fees.value;
  try {
    const [config] = strategyFactoryInterface.decodeFunctionData("createPortfolio", quote.data);
    const { weights } = selected;
    return (
      quoteFingerprint(quote) === quote.fingerprint &&
      config.salt === quote.intentId &&
      config.deadline === quote.binding.deadline &&
      config.maxQuote === quote.maxUsdc &&
      quote.maxUsdc === VAULT_FIRST_PURCHASE_RAW.budget &&
      quote.fees.gross * (BPS + VAULT_FIRST_PURCHASE_RAW.slippageBps) <= quote.maxUsdc * BPS &&
      quote.fees.gross - quote.fees.total === quote.estimatedUsdc &&
      quote.shares === quote.estimatedUsdc * 10n ** 12n &&
      quote.rows.length === config.assets.length &&
      quote.rows.length === config.amounts.length &&
      quote.rows.every(
        (row, i) => sameAddress(row.token.address, config.assets[i]) && row.amount === config.amounts[i],
      ) &&
      config.fees.depositRate === policy.depositRate &&
      config.fees.withdrawalRate === policy.withdrawalRate &&
      config.fees.accumulationBps === policy.accumulationBps &&
      BigInt(weights[0]) === policy.accumulationBps &&
      strategyFactoryInterface.encodeFunctionData("createPortfolio", [config, weights]) === quote.data &&
      hashValue(quote.fees) === hashValue(strategyFeeQuote(quote.fees.gross, policy.depositRate, weights))
    ); // expected: Malformed calldata cannot authorize confirmation.
  } catch {
    return false;
  }
}
export class WalletForkError extends Error {
  constructor(
    readonly forkReason: "behind" | "mismatch" | "rpc",
    readonly blockNumber: number,
    readonly appHash: string,
    readonly walletHash?: string,
  ) {
    super(
      forkReason === "mismatch"
        ? "Wallet and app are connected to different forks. Update your wallet RPC to the app's configured network, then refresh the quote."
        : forkReason === "behind"
          ? "Wallet RPC is behind or cannot find the app's block. Check the wallet RPC, then retry."
          : "Wallet RPC could not be reached. Check your wallet connection, then retry.",
    );
    this.name = "WalletForkError";
  }
}
function refuseFork(fork: WalletForkError, cause?: unknown): Result<never, WalletForkFailure> {
  return err({ code: "WALLET_FORK", message: fork.message, fork, ...(cause !== undefined && { cause }) });
}
/** Hold the target height fixed while a lagging wallet catches up. Never retry a
 * confirmed hash mismatch, or accept a common ancestor instead of this head. */
async function checkWalletBlock(wallet: Provider, expected: BlockRef): Promise<Result<void, WalletForkFailure>> {
  for (let attempt = 0; ; attempt++) {
    let walletBlock;
    try {
      walletBlock = await wallet.getBlock(expected.number);
    } catch (cause) {
      return refuseFork(new WalletForkError("rpc", expected.number, expected.hash), cause);
    }
    if (walletBlock?.hash)
      return walletBlock.hash === expected.hash
        ? ok(undefined)
        : refuseFork(new WalletForkError("mismatch", expected.number, expected.hash, walletBlock.hash));
    if (attempt === 2) return refuseFork(new WalletForkError("behind", expected.number, expected.hash));
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// Keep independent reads in small RPC batches and return vault order even if calls finish out of order.
async function readBasket<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const batchSize = 4;
  const results: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    results.push(...(await Promise.all(items.slice(start, start + batchSize).map(read))));
  }
  return results;
}
/** Every value in order, or the first refusal. */
function allAccepted<T, E>(results: ReadonlyArray<Result<T, E>>): Result<T[], E> {
  const values: T[] = [];
  for (const result of results) {
    if (result.kind === "error") return result;
    values.push(result.value);
  }
  return ok(values);
}

interface Backing {
  address: Address;
  shares: bigint;
  rows: IndexQuote["rows"];
  cash: bigint;
  supply: bigint;
  config: VaultFeePolicy;
}
function resizeReverted(error: unknown): undefined {
  if (error instanceof Error && "simulationCode" in error && error.simulationCode === "REVERTED") return undefined;
  throw error;
}
function invalidProof(): never {
  throw Object.assign(new Error("The ordered trade differs from the reviewed basket. Prepare the quote again."), {
    code: "INCOMPLETE",
  });
}

export class IndexClient {
  // A recomputed public fingerprint cannot turn an edited quote into a new signing authorization.
  // Reloads recover mined calls via the journal or prepare a fresh review from the draft.
  private readonly strategyFingerprints = new WeakMap<IndexQuote, string>();
  private readonly tokenReads = new IndexReadCache<TokenMeta>(512);
  private readonly ratioReads = new IndexReadCache<SpotRatio | undefined>(512);
  private readonly wiringReads = new IndexReadCache<void>(4);
  private readKey(block: BlockRef, identity: unknown): string {
    return hashValue([this.manifest, block.number, block.hash, identity]);
  }
  constructor(
    readonly manifest: IndexDeployment,
    readonly provider: JsonRpcProvider,
    private readonly simulate: typeof requestSimulation = requestSimulation,
  ) {}
  private get feeEnabled() {
    return this.manifest.executionVersion !== 2;
  }
  private get creationInterface() {
    switch (this.manifest.executionVersion) {
      case 2:
        return factoryInterface;
      case 5:
        return feeFactoryInterface;
      case 6:
        return strategyFactoryInterface;
    }
  }
  private vault(address: Address) {
    const abi =
      this.manifest.executionVersion === 6 ? STRATEGY_VAULT_ABI : this.feeEnabled ? FEE_VAULT_ABI : INDEX_VAULT_ABI;
    return new Contract(address, abi, this.provider);
  }
  async block(): Promise<BlockRef> {
    const b = await this.provider.getBlock("latest");
    if (!b?.hash) throw new Error("Chain block is unavailable.");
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
      throw new Error("Wrong chain for this deployment.");
    await this.wiringReads.read(this.readKey(block, "wiring"), () => this.validateWiring(block));
    await this.unchanged(block);
  }
  private async validateWiring(block: BlockRef): Promise<void> {
    if (this.manifest.executionVersion === 6) return verifyStrategyWiring(this.provider, this.manifest, block.number);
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
      throw new Error("Index deployment wiring mismatch.");
    if (this.feeEnabled) {
      const market = new Contract(executor, VAULT_EXECUTION_ABI, this.provider);
      if (!sameAddress(await market.settlementToken(at), quote)) throw new Error("Unexpected vault execution asset.");
      return;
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
      throw new Error("Unexpected route executor.");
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
    if ((await this.provider.getCode(address, block.number)) === "0x") throw new Error(`No token at ${address}.`);
    const t = new Contract(address, INDEX_ERC20_ABI, this.provider),
      at = { blockTag: block.number };
    const [name, symbol, decimals] = await Promise.all([t.name(at), t.symbol(at), t.decimals(at)]);
    if (decimals < 0n || decimals > 18n) throw new Error("Token decimals are unsupported.");
    return {
      address,
      name: String(name).slice(0, 200),
      symbol: String(symbol).slice(0, 80),
      decimals: Number(decimals),
    };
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
    return acceptedInput(await this.findRoute(address, block));
  }
  private async findRoute(address: Address, block: BlockRef): Promise<Result<PricedRoute, AssetFailure>> {
    if (sameAddress(address, this.manifest.settlementToken))
      return ok({ route: { kind: "v4", pools: [] }, ratio: { numerator: 1n, denominator: 1n } });
    await requireConstituentAtSnapshot(this.provider, this.manifest.chainId, address, block);
    if (this.feeEnabled) {
      const route = await this.feeRoute(address, block);
      if (route.kind === "index" && (await this.vault(address).nestingDepth({ blockTag: block.number })) !== 0n)
        return err({ code: "NOT_A_LEAF", message: "Only leaf vaults can be selected as constituents." });
      const ratio = await this.ratio(address, route, block);
      if (!ratio) return err({ code: "NO_PRICE", message: `No approved USDC value for ${address}.` });
      return ok({ route, ratio });
    }
    let route = this.manifest.assets?.find((a) => sameAddress(a.address, address))?.route;
    if (!route) {
      const f = new Contract(NATIVE_FACTORY, nativeAbi.factory, this.provider),
        at = { blockTag: block.number };
      if (await f.isLaunchToken(address, at)) {
        const rights = await f.creatorRights(address, at),
          hook = new Contract(NATIVE_HOOK, nativeAbi.hook, this.provider);
        const c = await hook.poolConfig(rights.poolId, at);
        if (
          c.initialized &&
          sameAddress(c.token, address) &&
          sameAddress(c.quoteToken, this.manifest.settlementToken)
        ) {
          const [currency0, currency1] =
            BigInt(address) < BigInt(c.quoteToken)
              ? [address, asAddress(c.quoteToken)]
              : [asAddress(c.quoteToken), address];
          route = {
            kind: "v4",
            pools: [
              {
                currency0,
                currency1,
                hooks: asAddress(NATIVE_HOOK),
                fee: 0,
                tickSpacing: Number(await f.tickSpacing(at)),
              },
            ],
          };
        }
      }
    }
    if (!route) {
      const discovery = await discoverV3BasketRoutes(this.provider, address, block);
      if (discovery.kind === "error") return discovery;
      const candidate = discovery.value.candidates[0];
      if (!candidate) return err({ code: "NO_ROUTE", message: `No liquid USDC route for ${address}.` });
      route = candidate.route;
    }
    await new Contract(this.manifest.contracts.executor, EXECUTOR_ABI, this.provider).validateTypedRoute(
      encodeExecutionRoute(route),
      this.manifest.settlementToken,
      address,
      { blockTag: block.number },
    );
    const ratio = await this.ratio(address, route, block);
    if (!ratio) return err({ code: "NO_PRICE", message: `No active price for ${address}.` });
    return ok({ route, ratio });
  }
  async ratio(address: Address, route: IndexRoute, block: BlockRef): Promise<SpotRatio | undefined> {
    return this.ratioReads.read(
      this.readKey(block, [address.toLowerCase(), route]),
      () => this.readRatio(address, route, block),
      (value) => value !== undefined,
    );
  }
  private async readRatio(address: Address, route: IndexRoute, block: BlockRef): Promise<SpotRatio | undefined> {
    if (sameAddress(address, this.manifest.settlementToken)) return { numerator: 1n, denominator: 1n };
    if (route.kind === "index") {
      const market = await this.market(route.address, undefined, block, false);
      return market.backingUsdc && market.supply > 0n
        ? { numerator: market.supply, denominator: market.backingUsdc }
        : undefined;
    }
    if (route.kind === "aerodrome")
      return vaultMarketRatio(this.provider, this.manifest.settlementToken, address, route, block);
    return route.kind === "v3"
      ? storedV3Spot(this.provider, route, block)
      : spotRatioForRoute(
          this.manifest.settlementToken,
          address,
          route.pools,
          await readV4SpotStates(this.provider, BASE_POOL_MANAGER, route.pools, block),
        );
  }
  /** Runs stock quotes and the final simulation on the state of `block`. A subclass may choose the block they run in. */
  protected callAt(tx: TransactionRequest, block: BlockRef): Promise<string> {
    return this.provider.call({ ...tx, blockTag: block.number });
  }
  private async stockQuote({
    method,
    pool,
    token,
    amount,
    block,
  }: {
    method: "quoteExactInputSingleV3" | "quoteExactOutputSingleV3";
    pool: Address;
    token: Address;
    amount: bigint;
    block: BlockRef;
  }): Promise<bigint> {
    const data = AERO_QUOTES.encodeFunctionData(method, [pool, token, amount, 0]);
    return AERO_QUOTES.decodeFunctionResult(method, await this.callAt({ to: AERO_QUOTER, data }, block))[0];
  }
  async cost(address: Address, route: IndexRoute, amount: bigint, block: BlockRef): Promise<bigint> {
    return acceptedInput(await this.quoteCost(address, route, amount, block));
  }
  private async quoteCost(
    address: Address,
    route: IndexRoute,
    amount: bigint,
    block: BlockRef,
  ): Promise<Result<bigint, AssetFailure>> {
    const usdc = this.manifest.settlementToken;
    if (amount <= 0n)
      return err({ code: "DEPOSIT_TOO_SMALL", message: "Deposit is too small for one of the basket assets." });
    if (sameAddress(address, usdc)) return ok(amount);
    switch (route.kind) {
      case "aerodrome":
        return ok(
          await this.stockQuote({ method: "quoteExactOutputSingleV3", pool: route.pool, token: usdc, amount, block }),
        );
      case "index": {
        const market = await this.market(route.address, undefined, block, false);
        return ok((await this.quoteBacking(market, amount, true)).fees.gross);
      }
      case "v4":
        return ok(await quoteV4BasketExactOutput(this.provider, usdc, address, route.pools, amount, block));
      case "v3": {
        const quote = await quoteV3BasketCandidates(
          this.provider,
          { candidates: [{ route, pools: [], spotRatio: { numerator: 1n, denominator: 1n } }], issues: [] },
          amount,
          block,
        );
        if (quote.kind === "error") return quote;
        if (quote.value.status !== "available")
          return err({ code: "NO_QUOTE", message: `This deposit amount cannot be quoted for ${address}.` });
        return ok(quote.value.amountIn);
      }
    }
  }
  private async backing(market: IndexMarket, shares: bigint, deposit: boolean) {
    const { address, block } = market;
    const v = this.vault(address),
      at = { blockTag: block.number };
    const [amounts, cash, config] = await Promise.all([
      deposit ? v.previewDeposit(shares, at) : v.previewRedeem(shares, at),
      v.previewCash(shares, deposit, at),
      v.fees(at),
    ]);
    const rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: BigInt(amounts[i]) }));
    if (rows.length !== amounts.length || (deposit && rows.some((row) => !row.amount)))
      throw new Error("Deposit is too small for one of the basket assets.");
    return { address, shares, rows, cash: BigInt(cash), config, supply: market.supply };
  }

  private async allocation(
    position: Backing,
    block: BlockRef,
    deposit: boolean,
    gross: bigint,
  ): Promise<IndexFeeQuote> {
    const { address, shares, config, supply } = position,
      v = this.vault(address),
      at = { blockTag: block.number };
    if (this.manifest.executionVersion === 6)
      return acceptedInput(
        await previewStrategyFees({
          provider: this.provider,
          manifest: this.manifest,
          address,
          vault: v,
          blockNumber: block.number,
          gross,
          deposit,
          shares,
          finalExit: !deposit && shares === supply,
          config,
        }),
      );
    const fee = deposit ? await v.previewFee(gross, true, at) : await v.previewExitFee(gross, shares, at);
    return {
      gross,
      total: fee.totalFee,
      protocol: fee.protocolFee,
      creator: fee.creatorFee,
      accumulation: fee.accumulationFee,
    };
  }

  private async quoteChildren(
    rows: IndexQuote["rows"],
    block: BlockRef,
    kind: "create" | "deposit" | "redeem",
    call?: OrderedCall,
  ) {
    const deposit = kind !== "redeem",
      positions: Backing[] = [],
      children: ChildSettlement[] = [];
    let proof: NestedSimulation | undefined;
    // Discover shared pools before requesting even one independent cost.
    const check = async () => {
      if (proof || this.manifest.executionVersion !== 6) return;
      const checked = checkStrategyLiquidity(
        rows,
        positions.flatMap((p) => p.rows),
        kind,
      );
      if (checked.kind === "ok") return;
      const response = call && this.manifest.chainId === ANVIL_CHAIN_ID ? await this.simulate(call.action) : undefined;
      if (!response || response.kind === "error") {
        const cause = response?.error.code;
        throw Object.assign(new Error(cause ? simulationReasons[cause] : checked.error.message), {
          code: checked.error.code,
          simulationCode: cause,
        });
      }
      if (!call || checkEnvelope(response.value, call, this.manifest.contracts.factory).kind === "error")
        invalidProof();
      proof = response.value;
    };
    await check();
    for (const row of rows) {
      if (row.route.kind !== "index" || (!deposit && row.amount === 0n)) continue;
      const child = await this.market(row.route.address, undefined, block, false);
      positions.push(await this.backing(child, row.amount, deposit));
      await check();
    }
    let childPrincipal = 0n,
      childTotal = 0n;
    if (proof && proof.children.length !== positions.length) invalidProof();
    for (const [i, position] of positions.entries()) {
      const { address, shares, rows, cash, config } = position;
      const invocation = proof?.children[i];
      const gross = invocation ? BigInt(invocation.gross) : await this.independentGross(position, block, deposit, 0n);
      const fees = await this.allocation(position, block, deposit, gross);
      if (!deposit && gross <= fees.total) invalidProof();
      if (
        invocation &&
        checkInvocation({
          value: invocation,
          rows,
          cash,
          fees,
          depositRate: config.depositRate,
          settlement: this.manifest.settlementToken,
          buy: deposit,
        }).kind === "error"
      )
        invalidProof();
      children.push({ vault: address, shares, rows, cash, fees });
      childTotal += fees.total;
      childPrincipal += deposit ? gross : gross - fees.total;
    }
    const ordered = proof && { action: proof.action, parent: proof.parent, children: proof.children };
    return { childPrincipal, childTotal, children, ordered };
  }

  private async independentGross(position: Backing, block: BlockRef, deposit: boolean, childPrincipal: bigint) {
    const amounts = await this.independent(
      position.rows.filter((row) => row.route.kind !== "index"),
      (row) =>
        deposit
          ? this.cost(row.token.address, row.route, row.amount, block)
          : this.proceeds(row.token.address, row.route, row.amount, block),
    );
    const principal = amounts.reduce((sum, amount) => sum + amount, position.cash + childPrincipal);
    return deposit ? vaultGross(principal, position.config.depositRate) : principal;
  }

  private async quoteBacking(market: IndexMarket, shares: bigint, deposit: boolean, call?: OrderedCall) {
    // Sizing retries change the shares, but use the same verified market snapshot.
    const { block } = market;
    await this.unchanged(block);
    const position = await this.backing(market, shares, deposit);
    const { rows, cash, config } = position;
    const { childPrincipal, childTotal, children, ordered } = await this.quoteChildren(
      rows,
      block,
      deposit ? "deposit" : "redeem",
      call,
    );
    const gross = ordered
      ? BigInt(ordered.parent.gross)
      : await this.independentGross(position, block, deposit, childPrincipal);
    const fees = await this.allocation(position, block, deposit, gross);
    if (
      ordered &&
      checkInvocation({
        value: ordered.parent,
        rows,
        cash,
        fees,
        depositRate: config.depositRate,
        settlement: this.manifest.settlementToken,
        buy: deposit,
        children: ordered.children,
        cap: BigInt(ordered.action.limit),
      }).kind === "error"
    )
      invalidProof();
    const settlement = this.manifest.executionVersion === 6 ? { cash, children, ordered } : undefined;
    const nested = nestedVaultFees(fees, childTotal, deposit);
    return { rows, fees, settlement, nestedFees: nested.kind === "some" ? nested.value : undefined };
  }
  private quote(value: Omit<IndexQuote, "fingerprint">): IndexQuote {
    const quote = { ...value, fingerprint: quoteFingerprint(value) };
    if (this.manifest.executionVersion === 6) this.strategyFingerprints.set(quote, quote.fingerprint);
    return quote;
  }
  protected get creationPricing(): "round-trip" | "funded" {
    return "round-trip";
  }

  async prepareCreate(account: Address, input: IndexCreateInput): Promise<IndexQuote> {
    return acceptedInput(await this.quoteLaunch(account, input));
  }
  private async quoteLaunch(
    account: Address,
    input: IndexCreateInput,
  ): Promise<Result<IndexQuote, LaunchQuoteFailure>> {
    if (this.manifest.executionVersion === 6) input = structuredClone(input);
    const launch = checkLaunchTerms(this.manifest, input);
    if (launch.kind === "error") return launch;
    const { metadataURI, picks, budget, slip, policy, weights } = launch.value;
    const strategy = this.manifest.executionVersion === 6;
    const block = await this.block();
    await this.validate(block);
    // A reload may change prices and the deadline. Keep the factory salt stable
    // only for the same draft, creator, deployment and requested launch terms.
    const scoped = input.draftId || strategy ? await journalScope(this, account) : ok(undefined);
    if (scoped.kind === "error") return scoped;
    const scope = scoped.value;
    const manifestHash = hashValue(this.manifest);
    const intentId =
      scope &&
      hashValue([
        scope,
        input.draftId || hexlify(randomBytes(32)),
        input.name.trim(),
        input.symbol.trim(),
        input.description.trim(),
        metadataURI,
        picks,
        budget,
        slip,
        policy,
        ...(strategy ? [weights, manifestHash] : []),
      ]);
    const indexed = this.manifest.executionVersion !== 2 && this.manifest.routePolicyVersion === 1;
    const available = policy ? vaultPrincipal(budget, policy.depositRate) : budget;
    // Independent quotes omit shared pool movement. Leave one basis point before checking the exact debit.
    const principalCap = indexed && picks.length > 1 ? (available * (BPS - 1n)) / BPS : available;
    const priced = allAccepted(
      await this.independent(picks, async (pick): Promise<Result<BasketLeg, LaunchQuoteFailure>> => {
        const token = await this.token(pick.address, block),
          { route, ratio } = await this.route(pick.address, block);
        if (ratio.numerator <= 0n || ratio.denominator <= 0n)
          return err({ code: "NO_PRICE", message: `No active price for ${pick.address}.` });
        const allocated = (((principalCap * pick.weight) / BPS) * BPS) / (BPS + slip);
        const amount = (allocated * ratio.numerator) / ratio.denominator;
        return ok({ row: { token, route, amount }, weight: pick.weight, ratio });
      }),
    );
    if (priced.kind === "error") return priced;
    const legs = priced.value;
    const rows = legs.map((leg) => leg.row);
    const deadline = await this.quoteDeadline(block),
      salt = intentId ?? hexlify(randomBytes(32));
    const principalLimit = (principalCap * BPS) / (BPS + slip);
    // Nested vaults round each child's underlying token amounts up. Resizing
    // exactly to the cap can keep producing the same debit one raw unit over.
    const funded = this.creationPricing === "funded" && strategy && indexed && this.manifest.chainId === ANVIL_CHAIN_ID;
    const resizeTarget = funded ? (principalLimit * (BPS - 1n)) / BPS : principalLimit;
    const spendLimit = (budget * BPS) / (BPS + slip);
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (indexed) {
        const weights = checkBasketWeights(legs);
        if (weights.kind === "error") return weights;
      }
      const config = {
        name: input.name.trim(),
        symbol: input.symbol.trim(),
        metadataURI,
        salt,
        assets: rows.map((r) => r.token.address),
        amounts: rows.map((r) => r.amount),
        maxQuote: budget,
        deadline,
      };
      const call: OrderedCall | undefined =
        strategy && weights && policy
          ? {
              data: this.creationInterface.encodeFunctionData("createPortfolio", [
                { ...config, fees: policy },
                weights,
              ]),
              action: {
                kind: "create",
                sender: account,
                blockHash: block.hash,
                deadline: String(deadline),
                limit: String(budget),
                name: config.name,
                symbol: config.symbol,
                metadataURI,
                salt,
                assets: config.assets,
                amounts: config.amounts.map(String),
                weights: [...weights],
                fees: {
                  depositRate: Number(policy.depositRate),
                  withdrawalRate: Number(policy.withdrawalRate),
                  accumulationBps: Number(policy.accumulationBps),
                },
              },
            }
          : undefined;
      const candidate = await this.quoteCreationRows(rows, block, call).catch(resizeReverted);
      if (!candidate) {
        await this.unchanged(block);
        for (const row of rows) row.amount = (row.amount * 95n) / 100n;
        continue;
      }
      if (candidate.kind === "error") return candidate;
      const { principal, childTotal, ordered, children } = candidate.value;
      if (principal > principalLimit) {
        await this.unchanged(block);
        if (attempt === maxAttempts) break;
        for (const row of rows) row.amount = (row.amount * resizeTarget) / principal;
        continue;
      }

      // Legacy route discovery may update the selected V3 path during sizing.
      const data =
        call?.data ??
        this.creationInterface.encodeFunctionData("createPortfolio", [
          {
            ...config,
            ...(policy ? { fees: policy } : { routes: rows.map((r) => encodeExecutionRoute(typedRoute(r.route))) }),
          },
        ]);
      let estimated = principal;
      let gross = policy ? vaultGross(principal, policy.depositRate) : principal;
      // A funded seed uses exact-output prices (or the ordered settlement proof)
      // and executes the real deposit. Wallet launches still prove the round trip.
      if (funded && gross > spendLimit) {
        await this.unchanged(block);
        for (const row of rows) row.amount = (row.amount * resizeTarget) / principal;
        continue;
      }
      if (policy && indexed && !funded) {
        const result = await previewBasket(this.provider, {
          address: this.manifest.preview,
          factory: this.manifest.contracts.factory,
          creation: data,
          blockNumber: block.number,
          budget,
          rate: policy.depositRate,
          slippageBps: slip,
        });
        if (result.kind === "error") {
          const failure = result.error;
          if (failure.code !== "SLIPPAGE" || attempt === maxAttempts) return result;
          await this.unchanged(block);
          for (const row of rows) row.amount = (row.amount * spendLimit) / failure.spent;
          continue;
        }
        estimated = result.value.principal;
        gross = result.value.spent;
      }
      const fees = !policy
        ? undefined
        : weights
          ? strategyFeeQuote(gross, policy.depositRate, weights)
          : vaultFeeQuote(gross, policy.depositRate, policy.accumulationBps);
      const predictedVault = asAddress(
        await new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider).predictVault(
          account,
          salt,
          { blockTag: block.number },
        ),
      );
      if (
        ordered &&
        (!fees ||
          !policy ||
          !sameAddress(ordered.parent.vault, predictedVault) ||
          checkInvocation({
            value: ordered.parent,
            rows,
            cash: 0n,
            fees,
            depositRate: policy.depositRate,
            settlement: this.manifest.settlementToken,
            buy: true,
            children: ordered.children,
            cap: budget,
          }).kind === "error")
      )
        invalidProof();
      await this.unchanged(block);
      const nested = fees ? nestedVaultFees(fees, childTotal, true) : undefined;
      const quote = this.quote({
        kind: "create",
        ...(strategy && { settlement: { cash: 0n, children, ordered }, slippageBps: slip }),
        intentId,
        binding: {
          account,
          manifestHash,
          scope,
          chainId: this.manifest.chainId,
          factory: this.manifest.contracts.factory,
          block,
          deadline,
        },
        to: this.manifest.contracts.factory,
        data,
        spender: this.manifest.contracts.factory,
        maxUsdc: budget,
        estimatedUsdc: estimated,
        shares: estimated * 10n ** 12n,
        rows,
        predictedVault,
        ...(fees && { fees, nestedFees: nested?.kind === "some" ? nested.value : undefined }),
      });
      return ok(quote);
    }
    return err({
      code: "OVER_BUDGET",
      message: "Could not fit this basket inside the USDC budget. Reduce the amount or change the basket.",
    });
  }

  private async quoteCreationRows(
    rows: IndexQuote["rows"],
    block: BlockRef,
    call?: OrderedCall,
  ): Promise<Result<BasketCost, AssetFailure>> {
    const { childPrincipal, childTotal, ordered, children } = await this.quoteChildren(rows, block, "create", call);
    if (ordered) return ok({ principal: BigInt(ordered.parent.net), childTotal, ordered, children });
    const amounts = allAccepted(
      await this.independent(rows, async (r): Promise<Result<bigint, AssetFailure>> => {
        if (r.route.kind === "index") return ok(0n);
        // A fee vault commits its exact path at deployment. Only v2 accepts a new path in calldata.
        if (r.route.kind === "v3" && !this.feeEnabled) {
          const discovery = await discoverV3BasketRoutes(this.provider, r.token.address, block);
          if (discovery.kind === "error") return discovery;
          const result = await quoteV3BasketCandidates(this.provider, discovery.value, r.amount, block);
          if (result.kind === "error") return result;
          if (result.value.status !== "available")
            return err({ code: "NO_QUOTE", message: `No executable USDC quote for ${r.token.symbol} at this amount.` });
          r.route = result.value.route;
          return ok(result.value.amountIn);
        }
        return ok(await this.cost(r.token.address, r.route, r.amount, block));
      }),
    );
    if (amounts.kind === "error") return amounts;
    const principal = amounts.value.reduce((sum, amount) => sum + amount, childPrincipal);
    return ok({ principal, childTotal, ordered, children });
  }
  async market(address: Address, account?: Address, supplied?: BlockRef, allowChildren = true): Promise<IndexMarket> {
    return acceptedInput(await this.readMarket(address, account, supplied, allowChildren));
  }
  private async readMarket(
    address: Address,
    account: Address | undefined,
    supplied: BlockRef | undefined,
    allowChildren: boolean,
  ): Promise<Result<IndexMarket, MarketFailure>> {
    const block = supplied ?? (await this.block());
    await this.validate(block);
    const at = { blockTag: block.number },
      f = new Contract(this.manifest.contracts.factory, INDEX_FACTORY_ABI, this.provider);
    if (!(await f.isVault(address, at)))
      return err({ code: "UNREGISTERED_PORTFOLIO", message: "Unregistered portfolio." });
    const v = this.vault(address);
    const [name, symbol, metadataURI, creator, supply, userShares, assets, closed, factory, executor, settlement] =
      await Promise.all([
        v.name(at),
        v.symbol(at),
        v.metadataURI(at),
        v.creator(at),
        v.totalSupply(at),
        account ? v.balanceOf(account, at) : 0n,
        v.constituents(at),
        v.closed(at),
        v.factory(at),
        v.executor(at),
        v.settlementToken(at),
      ]);
    if (
      !sameAddress(factory, this.manifest.contracts.factory) ||
      !sameAddress(executor, this.manifest.contracts.executor) ||
      !sameAddress(settlement, this.manifest.settlementToken)
    )
      return err({ code: "PORTFOLIO_MISMATCH", message: "Portfolio wiring mismatch." });
    const rawAssets: unknown = assets;
    // defect: the vault's ABI declares `constituents` as address[], which ethers decodes to an array or rejects
    if (!Array.isArray(rawAssets)) throw new Error("Invalid constituent list.");
    const readings = await this.independent<unknown, Result<Holding, MarketFailure>>(rawAssets, async (raw) => {
      // defect: ethers decodes each item of an address[] to a string
      if (typeof raw !== "string") throw new Error("Invalid constituent address.");
      const asset = asAddress(raw);
      const [token, route, rawAmount] = await Promise.all([
        this.token(asset, block),
        this.feeEnabled ? this.feeRoute(asset, block) : v.executionRoute(asset, at).then(decodeExecutionRoute),
        v.collateralBalance(asset, at),
      ]);
      const amount: unknown = rawAmount;
      // defect: the ABI declares `collateralBalance` as uint256, which ethers decodes to a bigint that is never negative
      if (typeof amount !== "bigint" || amount < 0n) throw new Error("Invalid collateral balance.");
      if (!allowChildren && route.kind === "index")
        return err({ code: "NESTED_TOO_DEEP", message: "Invalid nested vault depth." });
      // expected: a price that can't be read leaves this value and the portfolio's backing unknown, never zero.
      const ratio = await this.ratio(asset, route, block).catch(() => undefined);
      const valueUsdc = ratio ? (amount * ratio.denominator) / ratio.numerator : undefined;
      return ok({ token, amount, route, valueUsdc });
    });
    const accepted = allAccepted(readings);
    if (accepted.kind === "error") return accepted;
    const holdings = accepted.value;
    const cashUsdc: bigint | undefined = this.feeEnabled ? await v.cashBalance(at) : undefined;
    const backingUsdc = holdings.every((h) => h.valueUsdc !== undefined)
      ? holdings.reduce((n, h) => n + (h.valueUsdc ?? 0n), cashUsdc ?? 0n)
      : undefined;
    await this.unchanged(block);
    return ok({
      address,
      name,
      symbol,
      metadataURI,
      creator: asAddress(creator),
      supply,
      userShares,
      holdings,
      backingUsdc,
      cashUsdc,
      closed,
      block,
    });
  }
  private async tradeBinding(account: Address, block: BlockRef, deadline: bigint) {
    const binding = {
      account,
      chainId: this.manifest.chainId,
      factory: this.manifest.contracts.factory,
      block,
      deadline,
    };
    if (this.manifest.executionVersion !== 6) return binding;
    const scope = acceptedInput(await journalScope(this, account));
    await this.unchanged(block);
    return { ...binding, scope, manifestHash: hashValue(this.manifest) };
  }
  private tradeCall({
    kind,
    account,
    vault,
    shares,
    limit,
    deadline,
    block,
  }: {
    kind: "deposit" | "redeem";
    account: Address;
    vault: Address;
    shares: bigint;
    limit: bigint;
    deadline: bigint;
    block: BlockRef;
  }): OrderedCall {
    const data = vaultInterface.encodeFunctionData(kind === "deposit" ? "depositQuote" : "redeemQuote", [
      shares,
      limit,
      deadline,
    ]);
    return {
      data,
      action: {
        kind,
        vault,
        sender: account,
        blockHash: block.hash,
        shares: String(shares),
        limit: String(limit),
        deadline: String(deadline),
      },
    };
  }
  async prepareDeposit(account: Address, address: Address, budgetText: string, slippage: string): Promise<IndexQuote> {
    return acceptedInput(await this.quoteDeposit({ account, address, amount: budgetText, slippage }));
  }
  private async quoteDeposit({ account, address, amount, slippage }: TradeInput): Promise<Quoted> {
    const market = await this.market(address, account),
      block = market.block;
    if (market.closed || !market.backingUsdc || market.supply === 0n)
      return refuseTrade("PORTFOLIO_UNAVAILABLE", "Portfolio is closed or cannot be valued.");
    const parsedBudget = parseTokenAmount(amount, 6);
    if (parsedBudget.kind === "error") return parsedBudget;
    const parsedSlippage = parseSlippage(slippage);
    if (parsedSlippage.kind === "error") return parsedSlippage;
    const budget = parsedBudget.value,
      slip = parsedSlippage.value;
    if (budget <= 0n) return refuseTrade("DEPOSIT_NOT_POSITIVE", "Enter a positive deposit.");
    if (this.feeEnabled) {
      let shares = (((budget * market.supply) / market.backingUsdc) * BPS) / (BPS + slip);
      const deadline = await this.quoteDeadline(block);
      for (let attempt = 0; attempt < 5 && shares > 0n; ++attempt) {
        const call = this.tradeCall({
          kind: "deposit",
          account,
          vault: address,
          shares,
          limit: budget,
          deadline,
          block,
        });
        const candidate = await this.quoteBacking(market, shares, true, call).catch(resizeReverted);
        if (!candidate) {
          await this.unchanged(block);
          shares = (shares * 95n) / 100n;
          continue;
        }
        const { rows, fees, nestedFees, settlement } = candidate;
        if (fees.gross * (BPS + slip) <= budget * BPS) {
          await this.unchanged(block);
          const quote = this.quote({
            kind: "deposit",
            binding: await this.tradeBinding(account, block, deadline),
            to: address,
            data: call.data,
            spender: address,
            ...(settlement && { settlement, slippageBps: slip }),
            maxUsdc: budget,
            estimatedUsdc: fees.gross,
            fees,
            nestedFees,
            shares,
            rows,
          });
          return ok(quote);
        }
        shares = (shares * budget * (BPS - 1n)) / ((BPS + slip) * fees.gross);
      }
      return refuseTrade("OVER_LIMIT", "Deposit cannot fit its USDC limit including fees.");
    }
    let shares = (((budget * market.supply) / market.backingUsdc) * BPS) / (BPS + slip),
      estimated = 0n;
    const v = new Contract(address, INDEX_VAULT_ABI, this.provider);
    let rows: IndexQuote["rows"] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!shares) return refuseTrade("DEPOSIT_TOO_SMALL", "Deposit is too small.");
      const amounts: bigint[] = Array.from(await v.previewDeposit(shares, { blockTag: block.number }));
      rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
      estimated = 0n;
      for (const r of rows) estimated += await this.cost(r.token.address, r.route, r.amount, block);
      if (estimated * (BPS + slip) <= budget * BPS) break;
      // Leave one basis point for integer rounding in per-asset exact-output quotes.
      shares = (shares * budget * (BPS - 1n)) / ((BPS + slip) * estimated);
      if (attempt === 4) return refuseTrade("OVER_LIMIT", "Deposit cannot fit its USDC limit.");
    }
    const deadline = BigInt(block.timestamp + 300);
    await this.unchanged(block);
    const quote = this.quote({
      kind: "deposit",
      binding: { account, chainId: this.manifest.chainId, factory: this.manifest.contracts.factory, block, deadline },
      to: address,
      data: vaultInterface.encodeFunctionData("depositQuote", [shares, budget, deadline]),
      spender: address,
      maxUsdc: budget,
      estimatedUsdc: estimated,
      shares,
      rows,
    });
    return ok(quote);
  }
  async proceeds(address: Address, route: IndexRoute, amount: bigint, block: BlockRef): Promise<bigint> {
    if (!amount) return 0n;
    if (sameAddress(address, this.manifest.settlementToken)) return amount;
    if (route.kind === "aerodrome")
      return this.stockQuote({ method: "quoteExactInputSingleV3", pool: route.pool, token: address, amount, block });
    if (route.kind === "index") {
      const { fees } = await this.quoteBacking(
        await this.market(route.address, undefined, block, false),
        amount,
        false,
      );
      return fees.gross - fees.total;
    }
    if (route.kind === "v3") {
      const tokens = [...route.tokens].reverse(),
        fees = [...route.fees].reverse(),
        types = ["address"],
        values: Array<string | number> = [tokens[0]];
      fees.forEach((fee, i) => {
        types.push("uint24", "address");
        values.push(fee, tokens[i + 1]);
      });
      const q = new Contract(
        BASKET_V3_QUOTER,
        ["function quoteExactInput(bytes,uint256) returns(uint256 amountOut,uint160[],uint32[],uint256 gasEstimate)"],
        this.provider,
      );
      return (await q.quoteExactInput.staticCall(solidityPacked(types, values), amount, { blockTag: block.number }))
        .amountOut;
    }
    let current = address;
    const path = [...route.pools].reverse().map((p) => {
      const next = sameAddress(current, p.currency0) ? p.currency1 : p.currency0;
      current = next;
      return { intermediateCurrency: next, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks, hookData: "0x" };
    });
    const q = new Contract(
      BASE_V4_QUOTER,
      [
        "function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountOut,uint256 gasEstimate)",
      ],
      this.provider,
    );
    return (
      await q.quoteExactInput.staticCall(
        { exactCurrency: address, path, exactAmount: amount },
        { blockTag: block.number },
      )
    ).amountOut;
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
    return acceptedInput(await this.quoteRedeem({ account, address, amount: sharesText, slippage }, inKind));
  }
  private async quoteRedeem({ account, address, amount, slippage }: TradeInput, inKind: boolean): Promise<Quoted> {
    const market = await this.market(address, account),
      parsedShares = parseTokenAmount(amount, 18),
      block = market.block;
    if (parsedShares.kind === "error") return parsedShares;
    const shares = parsedShares.value;
    if (!shares || shares > market.userShares)
      return refuseTrade("SHARES_OUT_OF_RANGE", "Enter shares within your wallet balance.");
    if (this.feeEnabled) {
      if (inKind) return refuseTrade("USDC_ONLY", "This vault settles withdrawals in USDC.");
      const deadline = await this.quoteDeadline(block),
        parsedSlippage = parseSlippage(slippage);
      if (parsedSlippage.kind === "error") return parsedSlippage;
      const slip = parsedSlippage.value;
      const sale = (minimum: bigint) =>
        this.tradeCall({ kind: "redeem", account, vault: address, shares, limit: minimum, deadline, block });
      const probe = await this.quoteBacking(market, shares, false, sale(1n));
      const estimatedUsdc = probe.fees.gross - probe.fees.total;
      const minimum = (estimatedUsdc * (BPS - slip)) / BPS;
      if (minimum <= 0n) return refuseTrade("REDEMPTION_TOO_SMALL", "Redemption is too small for a USDC quote.");
      const call = sale(minimum);
      const { rows, fees, nestedFees, settlement } = probe.settlement?.ordered
        ? await this.quoteBacking(market, shares, false, call)
        : probe;
      if (fees.gross - fees.total !== estimatedUsdc) invalidProof();
      await this.unchanged(block);
      const quote = this.quote({
        kind: "redeem",
        binding: await this.tradeBinding(account, block, deadline),
        to: address,
        data: call.data,
        maxUsdc: 0n,
        estimatedUsdc,
        fees,
        nestedFees,
        shares,
        rows,
        ...(settlement && { settlement, slippageBps: slip }),
      });
      return ok(quote);
    }
    const amounts: bigint[] = Array.from(
      await new Contract(address, INDEX_VAULT_ABI, this.provider).previewRedeem(shares, { blockTag: block.number }),
    );
    const rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
    let estimated = 0n;
    if (!inKind) for (const r of rows) estimated += await this.proceeds(r.token.address, r.route, r.amount, block);
    const parsedSlippage = parseSlippage(slippage);
    if (parsedSlippage.kind === "error") return parsedSlippage;
    const min = (estimated * (BPS - parsedSlippage.value)) / BPS,
      deadline = BigInt(block.timestamp + 300);
    if (!inKind && min === 0n)
      return refuseTrade("REDEMPTION_TOO_SMALL", "Redemption is too small for a USDC quote. Use return basket assets.");
    await this.unchanged(block);
    const quote = this.quote({
      kind: inKind ? "redeemInKind" : "redeem",
      binding: { account, chainId: this.manifest.chainId, factory: this.manifest.contracts.factory, block, deadline },
      to: address,
      data: inKind
        ? vaultInterface.encodeFunctionData("redeemInKind", [shares, deadline])
        : vaultInterface.encodeFunctionData("redeemQuote", [shares, min, deadline]),
      maxUsdc: 0n,
      estimatedUsdc: estimated,
      shares,
      rows,
    });
    return ok(quote);
  }
  /** The current block, once the quote is still unedited, in time and on the wallet's own chain. */
  async checkQuote(
    q: IndexQuote,
    signer: Signer,
    mode: "sign" | "recover" = "sign",
  ): Promise<Result<BlockRef, QuoteFailure>> {
    if (
      quoteFingerprint(q) !== q.fingerprint ||
      (q.binding.manifestHash !== undefined && q.binding.manifestHash !== hashValue(this.manifest)) ||
      q.binding.chainId !== this.manifest.chainId ||
      !sameAddress(q.binding.factory, this.manifest.contracts.factory)
    )
      return err({ code: "QUOTE_CHANGED", message: "Quote changed. Prepare it again." });
    if (
      !sameAddress(await signer.getAddress(), q.binding.account) ||
      !signer.provider ||
      (await signer.provider.getNetwork()).chainId !== BigInt(q.binding.chainId)
    )
      return err({ code: "WALLET_CHANGED", message: "Wallet changed. Prepare the quote again." });
    if (this.manifest.executionVersion === 6) {
      const scope = q.binding.manifestHash ? await journalScope(this, q.binding.account) : undefined;
      if (scope?.kind === "error") return scope;
      if (!scope || scope.value !== q.binding.scope)
        return err({ code: "DEPLOYMENT_CHANGED", message: "Strategy deployment changed. Prepare the quote again." });
    }
    const expired = (at: BlockRef) =>
      mode === "sign" && (BigInt(at.timestamp) > q.binding.deadline || at.number - q.binding.block.number > 20);
    const refuseExpired = () => err({ code: "QUOTE_EXPIRED", message: "Quote expired. Prepare it again." } as const);
    const block = await this.block();
    if (expired(block)) return refuseExpired();
    await this.unchanged(q.binding.block);
    for (const expected of [q.binding.block, block]) {
      const shared = await checkWalletBlock(signer.provider, expected);
      if (shared.kind === "error") return shared;
    }
    // Catch a reset/reorg or quote expiry while waiting for the wallet.
    await this.unchanged(q.binding.block);
    await this.unchanged(block);
    const latest = await this.block();
    if (expired(latest)) return refuseExpired();
    if (this.manifest.executionVersion === 6 && mode === "sign") {
      const pending = await this.provider.getBlock("pending");
      if (latest.hash !== block.hash || !pending || BigInt(pending.timestamp) >= q.binding.deadline)
        return err({ code: "CHAIN_ADVANCED", message: "The chain advanced or this review expired. Review again." });
    }
    await this.validate(latest);
    return ok(block);
  }

  /** Whether the allowance already covers the reviewed maximum. */
  private async checkFunding(q: IndexQuote, signer: Signer, block: BlockRef): Promise<Reviewed<boolean>> {
    if (!q.spender) return ok(true);
    const token = new Contract(this.manifest.settlementToken, INDEX_ERC20_ABI, signer);
    const at = { blockTag: block.number };
    const [balance, allowance]: [bigint, bigint] = await Promise.all([
      token.balanceOf(q.binding.account, at),
      token.allowance(q.binding.account, q.spender, at),
    ]);
    await this.unchanged(block);
    if (balance < q.maxUsdc)
      return refuseReview(
        "INSUFFICIENT_USDC",
        `Insufficient USDC for the reviewed maximum. Account ${q.binding.account} has ${formatUnits(balance, 6)} USDC at block ${block.number}; ${formatUnits(q.maxUsdc, 6)} USDC required. Refresh the quote after funding.`,
      );
    return ok(allowance >= q.maxUsdc);
  }

  /** Approval can advance the fork. Replay the reviewed calldata without resizing it. */
  private async checkEconomics(q: IndexQuote, block: BlockRef): Promise<Reviewed> {
    const original = q.settlement?.ordered?.action;
    const call = original && { action: { ...original, blockHash: block.hash }, data: q.data };
    const compare = (next: IndexQuote["settlement"]): Reviewed => {
      // Approval can change allowance, gas and the head hash, never any settlement amount.
      const expected =
        call && q.settlement?.ordered
          ? { ...q.settlement, ordered: { ...q.settlement.ordered, action: call.action } }
          : q.settlement;
      return hashValue(next ?? null) === hashValue(expected ?? null)
        ? ok(undefined)
        : refuseReview("CHANGED_TERMS", "Vault amounts or fees changed. Prepare the quote again.");
    };
    if (q.kind !== "create") {
      if (this.manifest.executionVersion !== 6) return ok(undefined);
      const market = await this.market(q.to, undefined, block);
      const { rows, fees, nestedFees, settlement } = await this.quoteBacking(
        market,
        q.shares,
        q.kind === "deposit",
        call,
      );
      const settled = compare(settlement);
      if (settled.kind === "error") return settled;
      if (
        hashValue([rows, fees, nestedFees]) !== hashValue([q.rows, q.fees, q.nestedFees]) ||
        q.estimatedUsdc !== (q.kind === "deposit" ? fees.gross : fees.gross - fees.total)
      )
        return refuseReview("AMOUNTS_CHANGED", "Vault amounts or fees changed. Prepare the quote again.");
      await this.unchanged(block);
      return ok(undefined);
    }
    if (
      this.manifest.executionVersion === 2 ||
      this.manifest.routePolicyVersion !== 1 ||
      (this.manifest.executionVersion === 5 && block.hash === q.binding.block.hash)
    )
      return ok(undefined);
    const decoded = decodeCall(this.creationInterface, "createPortfolio", q.data);
    if (decoded.kind === "error") return decoded;
    const [config] = decoded.value;
    const result = await previewBasket(this.provider, {
      address: this.manifest.preview,
      factory: q.to,
      creation: q.data,
      blockNumber: block.number,
      budget: q.maxUsdc,
      rate: config.fees.depositRate,
      slippageBps: VAULT_FIRST_PURCHASE_RAW.slippageBps,
    });
    if (result.kind === "error") return refuseReview("SIMULATION_FAILED", result.error.message);
    const { childTotal, children, ordered } = await this.quoteChildren(q.rows, block, "create", call);
    if (this.manifest.executionVersion === 6) {
      const settled = compare({ cash: 0n, children, ordered });
      if (settled.kind === "error") return settled;
    }
    if (
      result.value.principal !== q.estimatedUsdc ||
      result.value.spent !== q.fees?.gross ||
      childTotal !== (q.nestedFees?.childTotal ?? 0n)
    )
      return refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.");
    if (this.manifest.executionVersion === 6) {
      const predicted = await new Contract(q.to, STRATEGY_FACTORY_ABI, this.provider).predictVault(
        q.binding.account,
        config.salt,
        { blockTag: block.number },
      );
      if (!q.predictedVault || !sameAddress(predicted, q.predictedVault))
        return refuseReview("VAULT_CHANGED", "The predicted vault changed. Prepare the quote again.");
      await this.unchanged(block);
    }
    return ok(undefined);
  }
  private verifyCall(q: IndexQuote): Reviewed {
    const deadline = q.binding.deadline;
    const strategy = this.manifest.executionVersion === 6;
    if (strategy !== !!q.fees?.strategy || (strategy && q.kind === "redeemInKind"))
      return refuseReview("DEPLOYMENT_MISMATCH", "Fee review does not match the selected deployment.");
    if (q.kind === "create") {
      const decoded = decodeCall(this.creationInterface, "createPortfolio", q.data);
      if (decoded.kind === "error") return decoded;
      const [config] = decoded.value;
      if (strategy) {
        const accepted = strategyReview(q);
        if (accepted.kind === "error") return accepted;
        const review = accepted.value;
        if (
          !q.intentId ||
          config.fees.accumulationBps !== BigInt(review.weights[0]) ||
          strategyFactoryInterface.encodeFunctionData("createPortfolio", [config, review.weights]) !== q.data ||
          review.feesHash !== hashValue(strategyFeeQuote(review.gross, config.fees.depositRate, review.weights)) ||
          q.shares !== q.estimatedUsdc * 10n ** 12n ||
          config.amounts.length !== q.rows.length
        )
          return refuseReview("CALL_MISMATCH", "Strategy configuration differs from the reviewed creation.");
      }
      if (
        !q.predictedVault ||
        !q.spender ||
        !sameAddress(q.to, this.manifest.contracts.factory) ||
        (q.intentId !== undefined && (!q.binding.scope || config.salt !== q.intentId)) ||
        (this.feeEnabled && q.maxUsdc !== VAULT_FIRST_PURCHASE_RAW.budget) ||
        !sameAddress(q.spender, q.to) ||
        config.maxQuote !== q.maxUsdc ||
        config.deadline !== deadline ||
        q.rows.length !== config.assets.length ||
        q.rows.some(
          (row, i) =>
            !sameAddress(row.token.address, config.assets[i]) ||
            row.amount !== config.amounts[i] ||
            (!this.feeEnabled && hashValue(row.route) !== hashValue(decodeExecutionRoute(config.routes[i]))),
        )
      )
        return refuseReview("CALL_MISMATCH", "Index creation calldata differs from the reviewed basket.");
      return ok(undefined);
    }
    const method = q.kind === "deposit" ? "depositQuote" : q.kind === "redeem" ? "redeemQuote" : "redeemInKind";
    const decoded = decodeCall(vaultInterface, method, q.data);
    if (decoded.kind === "error") return decoded;
    const args = decoded.value;
    if (
      (strategy && vaultInterface.encodeFunctionData(method, args) !== q.data) ||
      q.shares <= 0n ||
      args[0] !== q.shares ||
      args.at(-1) !== deadline ||
      (q.kind === "deposit" ? !q.spender || !sameAddress(q.spender, q.to) || args[1] !== q.maxUsdc : !!q.spender) ||
      (q.kind === "redeem" && args[1] <= 0n)
    )
      return refuseReview("CALL_MISMATCH", "Index call differs from the reviewed limits.");
    return ok(undefined);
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
    if (q.kind !== "create") throw new Error("Expected an index launch quote.");
    const { evidence } = await this.submit({ q, signer, progress, isCurrent, observe: () => {} });
    if (!evidence) throw new Error("Missing verified launch evidence.");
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
    const strategy = this.manifest.executionVersion === 6;
    const preparedFingerprint = this.strategyFingerprints.get(q);
    if (strategy) q = structuredClone(q);
    const current = (scope?: string) => {
      if ((scope && q.binding.scope && scope !== q.binding.scope) || !isCurrent(scope))
        throw new Error("Wallet account or network changed. Prepare the quote again.");
    };
    current();
    if (q.kind === "create" || strategy) {
      acceptedInput(await this.checkQuote(q, signer, "recover"));
      acceptedInput(this.verifyCall(q));
      current();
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
      const edited = strategy && q.fingerprint !== preparedFingerprint;
      const { block, gasLimit, beforeSign } = acceptedInput(
        edited
          ? refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.")
          : await this.prepareSubmission({ q, signer, progress, current, observe }),
      );
      return { block, gasLimit, beforeSign: async () => acceptedInput(await beforeSign()) };
    };
    // Recover launches and V6 trades first, even if the allowance was spent or the review expired.
    const ready = q.kind === "create" || strategy ? undefined : await prepare();
    const tracked = await trackedOutcome({
      reader: this,
      intent: {
        ...base,
        step: q.kind,
        call: tx,
        block: ready?.block ?? base.block,
        intentId: q.intentId,
        ...(strategy && { strategy: acceptedInput(strategyReview(q)) }),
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
    const outcome = trackedValue(tracked);
    current();
    progress(`Confirmed ${outcome.receipt.hash}`);
    return outcome;
  }

  /** Repeats the checks right before a prompt. A launch or a strategy trade also needs the same head as before.
   * The answer is whether the allowance already covers the reviewed maximum. */
  private async checkAgain(q: IndexQuote, signer: Signer, checked: BlockRef): Promise<Submittable<boolean>> {
    const head = await this.checkQuote(q, signer);
    if (head.kind === "error") return head;
    if ((q.kind === "create" || this.manifest.executionVersion === 6) && head.value.hash !== checked.hash)
      return refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.");
    return this.checkFunding(q, signer, head.value);
  }

  /** Every check of the quote, the approval if one is needed, and the simulation. A failed read, a refused or failed
   * approval transaction and a changed session still reject with their own error. */
  private async prepareSubmission({
    q,
    signer,
    progress,
    current,
    observe,
  }: {
    q: IndexQuote;
    signer: Signer;
    progress: (message: string) => void;
    current: (scope?: string) => void;
    observe: (p: QuickBuyProgress) => void;
  }): Promise<Submittable<ReadyCall>> {
    const checked = await this.checkQuote(q, signer);
    if (checked.kind === "error") return checked;
    const reviewed = checked.value;
    const verified = this.verifyCall(q);
    if (verified.kind === "error") return verified;
    const economics = await this.checkEconomics(q, reviewed);
    if (economics.kind === "error") return economics;
    const strategy = this.manifest.executionVersion === 6 ? strategyReview(q) : undefined;
    if (strategy?.kind === "error") return strategy;
    const base = {
      account: q.binding.account,
      expiresAt: Number(q.binding.deadline),
      review: q.fingerprint,
      ...(strategy && { strategy: strategy.value }),
    };
    let minimumBlock = q.binding.block.number;
    if (q.spender) {
      const token = new Contract(this.manifest.settlementToken, INDEX_ERC20_ABI, signer);
      const covered = await this.checkFunding(q, signer, reviewed);
      if (covered.kind === "error") return covered;
      if (!covered.value) {
        current();
        progress("Approve the USDC limit in your wallet.");
        observe({ kind: "approval", stage: "approving" });
        const call = {
          to: this.manifest.settlementToken,
          value: 0n,
          data: token.interface.encodeFunctionData("approve", [q.spender, q.maxUsdc]),
        };
        if (!(await token.approve.staticCall(q.spender, q.maxUsdc, { from: base.account })))
          return refuseReview("APPROVAL_REFUSED", "USDC approval simulation failed.");
        const approval = await trackedTransaction({
          reader: this,
          intent: { ...base, block: reviewed, step: "approval", call },
          signer,
          progress: (p) => {
            observe({ ...p, kind: "approval" });
            if (p.message || p.hash) progress(p.message ?? "Confirming USDC approval " + p.hash);
          },
          checkCurrent: current,
          gasLimit: undefined,
          beforeSign: async () => {
            const again = await this.checkAgain(q, signer, reviewed);
            // An allowance that appeared since the review means this approval is no longer the reviewed step.
            acceptedInput(
              again.kind === "ok" && again.value
                ? refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.")
                : again,
            );
          },
        });
        const receipt = trackedValue(approval);
        current();
        minimumBlock = receipt.blockNumber;
        const block = await this.block();
        if (block.number < minimumBlock || (await this.provider.getBlock(minimumBlock))?.hash !== receipt.blockHash)
          return refuseReview(
            "APPROVAL_UNCONFIRMED",
            "Waiting for a canonical approval block. Refresh the review shortly.",
          );
        const allowance = await new Contract(call.to, INDEX_ERC20_ABI, this.provider).allowance(
          base.account,
          q.spender,
          { blockTag: block.number },
        );
        if (allowance < q.maxUsdc) return refuseAllowance();
        await this.unchanged(block);
        observe({ kind: "approval", stage: "success", hash: receipt.hash, transactionStatus: "confirmed" });
      }
    }
    current();
    const rechecked = await this.checkQuote(q, signer);
    if (rechecked.kind === "error") return rechecked;
    const funded = rechecked.value;
    progress("Checking your transaction…");
    if (funded.number < minimumBlock)
      return refuseReview("BEHIND_APPROVAL", "The RPC is behind the confirmed approval.");
    if (funded.hash !== reviewed.hash) {
      const covered = await this.checkFunding(q, signer, funded);
      if (covered.kind === "error") return covered;
      if (!covered.value) return refuseAllowance();
      const repriced = await this.checkEconomics(q, funded);
      if (repriced.kind === "error") return repriced;
    }
    return this.simulateSubmission({ q, signer, funded, progress, current, observe });
  }

  /** The caller already approved the cap. Only the exact validated V6 quote at
   * the unchanged fork head may reuse its original economic simulation. */
  protected async prepareFundedForkCall(
    original: IndexQuote,
    signer: Signer,
  ): Promise<Submittable<{ from: Address; to: Address; data: string; value: bigint; gasLimit: bigint }>> {
    if (
      this.manifest.chainId !== ANVIL_CHAIN_ID ||
      this.manifest.executionVersion !== 6 ||
      this.strategyFingerprints.get(original) !== original.fingerprint ||
      !original.settlement
    )
      return refuseReview("LOCAL_QUOTE_REQUIRED", "Expected an unmodified local strategy quote.");
    const q = structuredClone(original);
    const funded = await this.checkQuote(q, signer);
    if (funded.kind === "error") return funded;
    const verified = this.verifyCall(q);
    if (verified.kind === "error") return verified;
    const sameHead = funded.value.hash === q.binding.block.hash;
    const covered = sameHead ? await this.checkFunding(q, signer, funded.value) : ok(false);
    if (covered.kind === "error") return covered;
    if (!covered.value) return refuseReview("FORK_CHANGED", "Fork head or allowance changed before submission.");
    const ready = await this.simulateSubmission({
      q,
      signer,
      funded: funded.value,
      progress: () => {},
      current: () => {},
      observe: () => {},
    });
    if (ready.kind === "error") return ready;
    const signable = await ready.value.beforeSign();
    if (signable.kind === "error") return signable;
    return ok({ from: q.binding.account, to: q.to, data: q.data, value: 0n, gasLimit: ready.value.gasLimit });
  }

  private async simulateSubmission({
    q,
    signer,
    funded,
    progress,
    current,
    observe,
  }: {
    q: IndexQuote;
    signer: Signer;
    funded: BlockRef;
    progress: (message: string) => void;
    current: () => void;
    observe: (p: QuickBuyProgress) => void;
  }): Promise<Submittable<ReadyCall>> {
    const strategy = this.manifest.executionVersion === 6;
    const tx = { from: q.binding.account, to: q.to, data: q.data, value: 0n };
    if (q.kind === "redeemInKind") {
      const amounts = await new Contract(q.to, INDEX_VAULT_ABI, this.provider).previewRedeem(q.shares, {
        blockTag: funded.number,
      });
      if (q.rows.length !== amounts.length || q.rows.some((row, i) => row.amount > amounts[i]))
        return refuseReview("AMOUNTS_CHANGED", "Redemption amounts changed. Review the basket again.");
    }
    const simulation = await this.callAt(tx, funded);
    if (
      q.kind === "create" &&
      (!q.predictedVault ||
        !sameAddress(this.creationInterface.decodeFunctionResult("createPortfolio", simulation)[0], q.predictedVault))
    )
      return refuseReview("VAULT_CHANGED", "Index creation simulation returned a different vault.");
    if (
      strategy &&
      q.kind !== "create" &&
      vaultInterface.decodeFunctionResult(q.kind === "deposit" ? "depositQuote" : "redeemQuote", simulation)[0] !==
        q.estimatedUsdc
    )
      return refuseReview(
        "AMOUNTS_CHANGED",
        "The simulated trade differs from the reviewed amount. Prepare the quote again.",
      );
    await this.unchanged(funded);
    const gas = await this.provider.estimateGas(tx);
    current();
    progress(
      q.kind === "create"
        ? "Confirm portfolio creation in your wallet."
        : "Confirm the portfolio transaction in your wallet.",
    );
    observe({ kind: "swap", stage: "writing" });
    const beforeSign = async (): Promise<Submittable> => {
      const covered = await this.checkAgain(q, signer, funded);
      if (covered.kind === "error") return covered;
      return covered.value ? ok(undefined) : refuseAllowance();
    };
    return ok({ block: funded, gasLimit: (gas * 120n) / 100n, beforeSign });
  }
}
