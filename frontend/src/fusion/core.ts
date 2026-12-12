import type { ClankerVersion } from "./live/venues/clanker-deployments";
import type { FeeMix } from "./index/feeMechanisms";

/** Exact decimal formatting for simulation amounts, independent of any chain SDK. */
export function formatUnits(value: bigint, decimals = 18): string {
  const sign = value < 0n ? "-" : "";
  const raw = (value < 0n ? -value : value).toString().padStart(decimals + 1,"0");
  if (!decimals) return sign + raw;
  const fraction = raw.slice(-decimals).replace(/0+$/,"");
  return sign + raw.slice(0,-decimals) + (fraction ? "." + fraction : "");
}
/** Display only: grouped, cut to `places` with integer math. `up` rounds limits a user may pay. */
export function displayUnits(value: bigint, decimals: number, places: number, up = false): string {
  const raw = value < 0n ? -value : value;
  const shown = Math.min(places, decimals);
  const step = 10n ** BigInt(decimals - shown);
  const units = raw / step + (up && raw % step ? 1n : 0n);
  const sign = value < 0n ? "-" : "";
  if (raw && !units) return `${sign ? ">-" : "<"}${formatUnits(1n, shown)}`;
  const [whole, fraction] = formatUnits(units, shown).split(".");
  return sign + whole.replace(/\B(?=(\d{3})+$)/g, ",") + (fraction ? "." + fraction : "");
}
export type TransactionStep = "idle" | "validating" | "approving" | "approval_confirming" | "simulating" | "writing" | "confirming" | "success" | "failed";

// Shared simulation models and exact-integer calculations.

// ───────────────────────────── constants ─────────────────────────────

export const WAD = 10n ** 18n;

export const BPS = 10_000n;

export const Q112 = 2n ** 112n;

export const MAX_ASSETS = 10;

export const HOUR = 3_600;

export const DAY = 86_400;

export const TWAP_MIN_WINDOW = 30 * 60;
// TreasuryPrice.MIN_WINDOW
export const TWAP_MAX_WINDOW = DAY;
// TreasuryPrice.MAX_WINDOW
export const TWAP_MAX_AGE = HOUR;
// TreasuryPrice.MAX_AGE
export const TWAP_DEVIATION = 200n;
// TreasuryPrice.DEVIATION, bps
export const STRATEGY_COOLDOWN = 30 * 60;

export const UTC8 = 8 * HOUR;

export const MIN_HOLD_LOW = 100_000n;
// minimumShareBalance >= maxSupply / 100000
export const MIN_HOLD_HIGH = 1_000n;
// minimumShareBalance <= maxSupply / 1000
export const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;

export const FEED_SENTINEL = `0x${"feed".repeat(10)}` as Address;

// ───────────────────────────── types ─────────────────────────────

export type Address = `0x${string}`;

export type Tab = "discover" | "launch";

export type Kind = "season" | "kol" | "theme" | "stocks" | "community";

export type Group = "bluechip" | "stock" | "graduate";

export type Params = Record<string, string | number>;

export type Side = "buy" | "sell";

export type Route = "vault" | "pool";

export type QuoteIssue =
  "amount" | "inventory" | "liquidity" | "dust" | "balance" | "budget";

export type TwapState = "ready" | "record" | "wait" | "none";

export type Mode = "demo" | "live";

export interface Reserves {
  asset: bigint;
  quote: bigint;
}

export interface AssetInfo {
  /** Identity is chain + address. Catalog membership never authorizes a transaction. */
  chainId?: number;
  catalogChainId?: number;
  sources?: Array<"clanker" | "stocks" | "fusion" | "operator">;
  launchVenue?: "clanker";
  category?: "stock" | "crypto" | "unknown";
  fusionRegistration?: { factory?: Address; vault: Address; venue?: "clanker" };
  capability?: { inKind: "unknown" | "available" | "unavailable"; quote: "unknown" | "available" | "unavailable"; reason?: string; block?: number };
  catalogMetrics?: { source: "clanker"; observedAt: number; marketUpdatedAt?: number; priceUsd?: number; supplyValueUsd?: number; volume24hUsd?: number; changes?: Array<number | null> };
  catalogNote?: string;
  statsUnit?: string;
  statsBlock?: number;
  version?: ClankerVersion;
  source?: "clanker-public-index" | "stock-catalog" | "fusion-registry" | "operator-manifest";
  trending?: { creator?: string | null; createdAt?: string | null; pair?: string | null; changes?: Array<number | null>; volume?: number | null; liquidity?: number | null };
  address: Address;
  symbol: string;
  nameKey: string;
  group: Group;
  pool: Reserves | null; // direct USD pair on demo AMM
  issue?:
  | "unsupportedPair"
  | "transferTax"
  | "notAllowed"
  | "metadataUnavailable"
  | "loading"
  | "priceUnavailable"
  | "priceStale"
  | "noLiquidity";
  change?: number; // Reported 24h percentage-point change; absent when unavailable.
  price?: number; // USD price from the live demo pool pair
  marketCap?: number; // USD, from an indexer (demo only for now); ranks the Top-N launch preset
  name?: string; // display name when there is no translated nameKey
  logoURI?: string;
}

export interface RevenueCfg {
  buyTaxBps: number;
  sellTaxBps: number;
  dividendBps: number;
  liquidityBps: number;
  taxDuration: number;
  antiFarmerDuration: number;
  dividendToken: Address;
  minimumShareBalance: bigint;
  accumulationBps: number;
  retirementBps: number;
  minStrategyQuote: bigint;
}

export interface Observation {
  price: bigint;
  priceTime: number;
  timestamp: number;
}

export interface IndexState {
  logoURI?: string;
  token: Address;
  vault: Address;
  creator: Address;
  name: string;
  symbol: string;
  nameKey?: string;
  themeKey?: string;
  kind: Kind;
  launchedAt: number; // seconds, 0 when unknown
  assets: Address[];
  collateral: bigint[];
  outstanding: bigint;
  inventory: bigint;
  maxSupply: bigint;
  cfg: RevenueCfg;
  creatorCredit: bigint;
  accCash: bigint;
  retCash: bigint;
  pending: { creator: bigint; acc: bigint; ret: bigint };
  lastAcc: number;
  lastRet: number;
  observations: Record<string, Observation>;
  pool: { share: bigint; quote: bigint };
  closed: boolean;
  undispatched: bigint | null; // tax liquidated in the token's TaxProcessor, waiting for dispatch()
  disclosure: string; // the vault's on-chain description()
  holders?: number;
  revenue?: bigint; // lifetime tax revenue to the vault slot, demo only
  change?: number;
  volume?: bigint; // 24h pool volume in USD, from an indexer (demo only for now)
  vaultGrowth?: number; // 7-day change in vault value, from an indexer (demo only for now)
  spark?: number[]; // 24h pool price path, oldest first, from an indexer (demo only for now)
  tape?: Trade[]; // latest pool trades, newest first, from an indexer (demo only for now)
}

export interface Trade {
  side: "buy" | "sell";
  trader: Address;
  usd: bigint;
  at: number;
}

export interface Activity {
  kind: "mint" | "redeem" | "buy" | "sell" | "claim" | "create";
  token: Address;
  shares: bigint;
  usd: bigint;
  at: number;
}

export interface UserState {
  address: Address;
  usd: bigint;
  shares: Record<string, bigint>;
  dividends: Record<string, bigint>;
  activity: Activity[];
}

export interface FactoryState {
  address?: Address;
  usd: Address;
  maxSupply: bigint;
  minimumLiquidity: bigint;
  identityReady?: boolean;
  candidates: Address[];
}

export interface Snapshot {
  live?: import("./live/types").LiveSnapshot;
  scope?: string;
  mode: Mode;
  now: number;
  factory: FactoryState;
  assets: Record<string, AssetInfo>;
  indexes: IndexState[];
  user: UserState | null;
  dividendsLive: boolean;
  routerReady: boolean;
}

export interface Leg {
  asset: Address;
  amount: bigint;
  usd: bigint | null;
}

export interface VaultQuote {
  shares: bigint;
  usd: bigint;
  legs: Leg[];
  acc: bigint;
  ret: bigint;
  issue?: QuoteIssue;
  impact: number;
}

export interface PoolQuote {
  shares: bigint;
  usd: bigint;
  tax: bigint;
  issue?: QuoteIssue;
  impact: number;
}

export interface CreatePick {
  asset: Address;
  weight: string;
}

export interface CreateForm {
  /** Local only. A fresh form, including Start Over, starts a distinct launch. */
  draftId?: string;
  name: string;
  symbol: string;
  description: string;
  picks: CreatePick[];
  image: string;
  imagePreview: string;
  website: string;
  twitter: string;
  telegram: string;
  github: string;
  youtube: string;
  debox: string;
  nav: string;
  seed: string;
  poolShares: string;
  poolUsd: string;
  slippage: string;
  buyTax: string;
  sellTax: string;
  taxDays: string;
  antiFarmerMinutes: string;
  dividends: string;
  lp: string;
  acc: string;
  ret: string;
  /** Version 5 vault: where the net fee goes. Only basket accumulation reaches the contract; see feeMechanisms. */
  feeMix?: FeeMix;
  dividendToken: "usd" | "self";
  minHold: string;
  minStrategy: string;
  /** Live launch: desired creator shares bought in the native launch buy. */
  creatorShares?: string;
  /** Live launch: native opening anti-snipe schedule. */
  antiSnipe?: boolean;
}

export interface CreatePlan {
  ok: boolean;
  errors: string[];
  warnings: string[];
  budget: bigint;
  amounts: bigint[];
  legs: Leg[];
  basketCost: bigint;
  maxUSD: bigint;
  liquidity: bigint;
  total: bigint;
  seedShares: bigint;
  poolShares: bigint;
  creatorShares: bigint;
  launchNav: number;
  poolPrice: number;
  premium: number;
  cfg: RevenueCfg | null;
  sorted: Address[];
  minHoldShares: bigint;
  impact: number;
}

export interface Backend extends MarketData, PortfolioOperations {
  /** Resume submitted operations for this wallet using reads only. */
  resumeTransactions?(account: Address): void;
  predictToken(factory: FactoryState, salt: Address): Address;
  mineSalt(factory: FactoryState, seed: string, onProgress: (tried: number) => void, isCancelled: () => boolean): Promise<Address | null>;
}

export interface MarketData {
  loadShell?(account?: Address, signal?: AbortSignal): Promise<import("./live/hostReads").HostReadResult<Snapshot>>;
  loadTokenSnapshot?(identity: import("./live/hostReads").TokenSnapshotIdentity, account?: Address, signal?: AbortSignal): Promise<import("./live/hostReads").HostReadResult<Snapshot>>;
  load(account?: Address, signal?: AbortSignal): Promise<Snapshot>;
}

export interface PortfolioOperations {
  mode: Mode;
  /** Optional adapter-owned image storage. */
  uploadImage?: (file: File) => Promise<string>;
  mint(
    index: IndexState,
    shares: bigint,
    maxUSD: bigint,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  redeem(
    index: IndexState,
    shares: bigint,
    minUSD: bigint,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  poolTrade(
    index: IndexState,
    side: Side,
    amount: bigint,
    minOut: bigint,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  claim(
    index: IndexState,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  observe(
    index: IndexState,
    asset: Address,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  accumulate(
    index: IndexState,
    scaleWad: bigint,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  retire(
    index: IndexState,
    budget: bigint,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  forward(
    index: IndexState,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  dispatch(
    index: IndexState,
    onStep: (step: TransactionStep) => void,
  ): Promise<void>;
  create(
    plan: CreatePlan,
    form: CreateForm,
    salt: Address,
    onStep: (step: TransactionStep) => void,
  ): Promise<Address>;
}

export const low = (value: string) => value.toLowerCase();

export const same = (a?: string, b?: string) => !!a && !!b && low(a) === low(b);

export const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

export const mulDiv = (a: bigint, b: bigint, c: bigint, up = false) =>
  c === 0n ? 0n : up ? ceilDiv(a * b, c) : (a * b) / c;

export const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

export const toNum = (value: bigint, decimals = 18) =>
  parseFloat(formatUnits(value, decimals));

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export const smallInt = (value: bigint) => parseInt(value.toString(), 10);

// demo AMM router math, 0.25% fee.
export function amountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint) {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const withFee = amountIn * 9975n;
  return (withFee * reserveOut) / (reserveIn * 10_000n + withFee);
}

export function amountIn(
  out: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): bigint | null {
  if (out <= 0n) return 0n;
  if (out >= reserveOut || reserveIn <= 0n) return null;
  return (reserveIn * out * 10_000n) / ((reserveOut - out) * 9975n) + 1n;
}

// Parse a decimal string without floating point. Returns 0n for invalid or empty input.
export function parseAmount(text: string, decimals = 18): bigint {
  const clean = text.replace(/[,\s]/g, "");
  if (!/^\d*\.?\d*$/.test(clean) || clean === "" || clean === ".") return 0n;
  const [whole, frac = ""] = clean.split(".");
  return (
    BigInt(whole || "0") * 10n ** BigInt(decimals) +
    BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0")
  );
}

export const pctToBps = (text: string) => smallInt(parseAmount(text, 2));

export const decimalText = (value: bigint, decimals = 18, places = 6) => {
  const text = formatUnits(value, decimals);
  const [whole, frac = ""] = text.split(".");
  const cut = frac.slice(0, places).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole;
};

export const isUsd = (snap: Snapshot, asset: Address) =>
  same(asset, snap.factory.usd);

export const spotQ112 = (pool: Reserves) =>
  pool.asset === 0n ? 0n : (pool.quote << 112n) / pool.asset;

export const assetPrice = (snap: Snapshot, asset: Address) => {
  if (isUsd(snap, asset)) return 1;
  const pool = snap.assets[low(asset)]?.pool;
  return pool && pool.asset > 0n ? toNum(pool.quote) / toNum(pool.asset) : 0;
};

export const assetPriceText = (price?: number) => {
  if (!price || !Number.isFinite(price)) return "—";
  if (price < 0.01) return `$${price.toPrecision(4)}`;
  return `$${price.toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
};

export const assetValue = (snap: Snapshot, asset: Address, amount: bigint) => {
  if (isUsd(snap, asset)) return amount;
  const pool = snap.assets[low(asset)]?.pool;
  return pool && pool.asset > 0n ? mulDiv(amount, pool.quote, pool.asset) : 0n;
};

export const taxActive = (index: IndexState, now: number) =>
  index.launchedAt === 0 || now < index.launchedAt + index.cfg.taxDuration;

export const taxEnds = (index: IndexState) =>
  index.launchedAt === 0 ? 0 : index.launchedAt + index.cfg.taxDuration;

// previewDeposit (ceil) and previewRedeem (floor).
export const proportional = (index: IndexState, shares: bigint, up: boolean) =>
  index.collateral.map((amount) =>
    mulDiv(amount, shares, index.outstanding, up),
  );

// previewStrategyCash: pending revenue is included before sync, like the vault does.
export function strategyCash(index: IndexState, shares: bigint, issuance: boolean) {
  const acc = index.accCash + index.pending.acc;
  const ret = index.retCash + index.pending.ret;
  return {
    acc: mulDiv(acc, shares, index.outstanding, issuance),
    ret: mulDiv(ret, shares, index.outstanding, issuance),
  };
}

export function backing(snap: Snapshot, index: IndexState) {
  const collateralWei = index.assets.reduce(
    (sum, asset, i) => sum + assetValue(snap, asset, index.collateral[i]),
    0n,
  );
  const strategyWei =
    index.accCash + index.retCash + index.pending.acc + index.pending.ret;
  const collateral = toNum(collateralWei);
  const strategy = toNum(strategyWei);
  const total = collateral + strategy;
  const outstanding = toNum(index.outstanding);
  const weights = index.assets.map((asset, i) =>
    collateral > 0
      ? toNum(assetValue(snap, asset, index.collateral[i])) / collateral
      : 0,
  );
  return {
    collateralWei,
    strategyWei,
    collateral,
    strategy,
    total,
    nav: outstanding > 0 ? total / outstanding : 0,
    weights,
  };
}

export const poolPrice = (index: IndexState) =>
  index.pool.share > 0n ? toNum(index.pool.quote) / toNum(index.pool.share) : 0;

export function premiumOf(snap: Snapshot, index: IndexState) {
  const nav = backing(snap, index).nav;
  const price = poolPrice(index);
  return nav > 0 && price > 0 ? price / nav - 1 : 0;
}

export function quoteMint(
  snap: Snapshot,
  index: IndexState,
  shares: bigint,
): VaultQuote {
  const empty: VaultQuote = {
    shares,
    usd: 0n,
    legs: [],
    acc: 0n,
    ret: 0n,
    impact: 0,
  };
  if (shares <= 0n || index.outstanding === 0n)
    return { ...empty, issue: "amount" };
  if (shares > index.inventory) return { ...empty, issue: "inventory" };
  const amounts = proportional(index, shares, true);
  let spot = 0n;
  const legs = amounts.map((amount, i): Leg => {
    const asset = index.assets[i];
    if (isUsd(snap, asset)) {
      spot += amount;
      return { asset, amount, usd: amount };
    }
    const pool = snap.assets[low(asset)]?.pool;
    if (!pool) return { asset, amount, usd: null };
    spot += mulDiv(amount, pool.quote, pool.asset);
    return { asset, amount, usd: amountIn(amount, pool.quote, pool.asset) };
  });
  const { acc, ret } = strategyCash(index, shares, true);
  const legCost = legs.reduce((sum, leg) => sum + (leg.usd ?? 0n), 0n);
  const usd = legCost + acc + ret;
  const issue = legs.some((leg) => leg.usd === null) ? "liquidity" : undefined;
  return {
    shares,
    usd,
    legs,
    acc,
    ret,
    issue,
    impact: spot > 0n ? toNum(legCost) / toNum(spot) - 1 : 0,
  };
}

export function quoteRedeem(
  snap: Snapshot,
  index: IndexState,
  shares: bigint,
): VaultQuote {
  const empty: VaultQuote = {
    shares,
    usd: 0n,
    legs: [],
    acc: 0n,
    ret: 0n,
    impact: 0,
  };
  if (shares <= 0n || index.outstanding === 0n)
    return { ...empty, issue: "amount" };
  if (shares > index.outstanding) return { ...empty, issue: "balance" };
  const amounts = proportional(index, shares, false);
  let spot = 0n;
  let dust = false;
  const legs = amounts.map((amount, i): Leg => {
    const asset = index.assets[i];
    if (isUsd(snap, asset)) {
      spot += amount;
      return { asset, amount, usd: amount };
    }
    const pool = snap.assets[low(asset)]?.pool;
    if (!pool) return { asset, amount, usd: null };
    const out = amountOut(amount, pool.asset, pool.quote);
    if (amount > 0n && out === 0n) dust = true;
    spot += mulDiv(amount, pool.quote, pool.asset);
    return { asset, amount, usd: out };
  });
  const { acc, ret } = strategyCash(index, shares, false);
  const legOut = legs.reduce((sum, leg) => sum + (leg.usd ?? 0n), 0n);
  const issue = legs.some((leg) => leg.usd === null)
    ? "liquidity"
    : dust
      ? "dust"
      : undefined;
  return {
    shares,
    usd: legOut + acc + ret,
    legs,
    acc,
    ret,
    issue,
    impact: spot > 0n ? 1 - toNum(legOut) / toNum(spot) : 0,
  };
}

// Largest share amount whose mint cost fits the budget (cost is monotonic in shares).
export function sharesForBudget(
  snap: Snapshot,
  index: IndexState,
  budget: bigint,
): bigint {
  if (budget <= 0n || index.outstanding === 0n) return 0n;
  const b = backing(snap, index);
  const total = b.collateralWei + b.strategyWei;
  let hi =
    total > 0n
      ? minBig(
        index.inventory,
        mulDiv(budget * 2n, index.outstanding, total) + 1n,
      )
      : index.inventory;
  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    const q = quoteMint(snap, index, mid);
    if (!q.issue && q.usd <= budget) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

export function quotePool(
  snap: Snapshot,
  index: IndexState,
  side: Side,
  amount: bigint,
): PoolQuote {
  const active = taxActive(index, snap.now);
  if (amount <= 0n)
    return { shares: 0n, usd: 0n, tax: 0n, issue: "amount", impact: 0 };
  const price = poolPrice(index);
  if (side === "buy") {
    const out = amountOut(amount, index.pool.quote, index.pool.share);
    const tax = active ? (out * BigInt(index.cfg.buyTaxBps)) / BPS : 0n;
    const ideal = price > 0 ? toNum(amount) / price : 0;
    return {
      shares: out - tax,
      usd: amount,
      tax,
      issue: out === 0n ? "liquidity" : undefined,
      impact: ideal > 0 ? 1 - toNum(out) / ideal : 0,
    };
  }
  const tax = active ? (amount * BigInt(index.cfg.sellTaxBps)) / BPS : 0n;
  const out = amountOut(amount - tax, index.pool.share, index.pool.quote);
  const ideal = toNum(amount - tax) * price;
  return {
    shares: amount,
    usd: out,
    tax,
    issue: out === 0n ? "liquidity" : undefined,
    impact: ideal > 0 ? 1 - toNum(out) / ideal : 0,
  };
}

export function splitOf(cfg: RevenueCfg) {
  const vault = 10_000 - cfg.dividendBps - cfg.liquidityBps;
  return {
    dividends: cfg.dividendBps,
    lp: cfg.liquidityBps,
    creator: vault - cfg.accumulationBps - cfg.retirementBps,
    acc: cfg.accumulationBps,
    ret: cfg.retirementBps,
    vault,
  };
}

// The vault's _splitRevenue, with remainders carried, for the demo dispatch.
export function splitVaultRevenue(cfg: RevenueCfg, excess: bigint) {
  const strategyBps = BigInt(cfg.accumulationBps + cfg.retirementBps);
  if (strategyBps === 0n) return { creator: excess, acc: 0n, ret: 0n };
  const vaultBps = BigInt(10_000 - cfg.dividendBps - cfg.liquidityBps);
  const strategies = (excess * strategyBps) / vaultBps;
  const acc = (strategies * BigInt(cfg.accumulationBps)) / strategyBps;
  return { creator: excess - strategies, acc, ret: strategies - acc };
}

export function twapState(index: IndexState, asset: Address, now: number): TwapState {
  const obs = index.observations[low(asset)];
  if (!obs || obs.timestamp === 0) return "none";
  if (obs.price > 0n && now - obs.priceTime <= TWAP_MAX_AGE) return "ready";
  return now - obs.timestamp >= TWAP_MIN_WINDOW ? "record" : "wait";
}

export function withinBand(obs: Observation | undefined, spot: bigint) {
  if (!obs || obs.price === 0n) return false;
  const lowQ = (obs.price * (BPS - TWAP_DEVIATION)) / BPS;
  const highQ = ceilDiv(obs.price * (BPS + TWAP_DEVIATION), BPS);
  return spot >= lowQ && spot <= highQ;
}

// executeAccumulation preflight: the largest scale every leg can buy inside its caps.
export function accumulationPlan(snap: Snapshot, index: IndexState) {
  const budget = index.accCash + index.pending.acc;
  const enabled = index.cfg.accumulationBps > 0;
  const cooldownEnds = index.lastAcc + STRATEGY_COOLDOWN;
  const legs = index.assets.filter((asset) => !isUsd(snap, asset));
  const prices = legs.map((asset) => ({
    asset,
    state: twapState(index, asset, snap.now),
    inBand: withinBand(
      index.observations[low(asset)],
      spotQ112(snap.assets[low(asset)]?.pool ?? { asset: 1n, quote: 0n }),
    ),
  }));
  const pricesReady = prices.every(
    (item) => item.state === "ready" && item.inBand,
  );
  const costOf = (scaleWad: bigint) => {
    let used = 0n;
    for (let i = 0;i < index.assets.length;i += 1) {
      const asset = index.assets[i];
      const q = mulDiv(index.collateral[i], scaleWad, WAD);
      if (q === 0n) return null;
      if (isUsd(snap, asset)) {
        used += q;
        continue;
      }
      const pool = snap.assets[low(asset)]?.pool;
      const obs = index.observations[low(asset)];
      if (!pool || !obs) return null;
      const high = ceilDiv(obs.price * (BPS + TWAP_DEVIATION), BPS);
      const cap = minBig(mulDiv(q, high, Q112, true), pool.quote / 100n);
      const cost = amountIn(q, pool.quote, pool.asset);
      if (cost === null || cost > cap) return null;
      used += cost;
    }
    return used;
  };
  let scale = 0n;
  if (enabled && pricesReady && budget > 0n) {
    let lo = 0n;
    let hi = WAD;
    while (hi - lo > WAD / 1_000_000n) {
      const mid = (lo + hi) / 2n;
      const used = costOf(mid);
      if (used !== null && used <= budget) lo = mid;
      else hi = mid;
    }
    scale = lo;
  }
  const used = scale > 0n ? (costOf(scale) ?? 0n) : 0n;
  const ready =
    enabled &&
    pricesReady &&
    snap.now >= cooldownEnds &&
    budget >= index.cfg.minStrategyQuote &&
    used >= index.cfg.minStrategyQuote &&
    scale > 0n;
  return {
    enabled,
    budget,
    cooldownEnds,
    prices,
    pricesReady,
    scale,
    used,
    ready,
  };
}

// executeRetirement preflight. Budget is capped by the pot and 1% of the pool's quote reserve, and
// (new in this release) the gross router output must stay within TWAP + 2% whatever the tax is.
export function retirementPlan(snap: Snapshot, index: IndexState) {
  const pot = index.retCash + index.pending.ret;
  const enabled = index.cfg.retirementBps > 0;
  const cooldownEnds = index.lastRet + STRATEGY_COOLDOWN;
  const state = twapState(index, index.token, snap.now);
  const obs = index.observations[low(index.token)];
  const inBand = withinBand(
    obs,
    spotQ112({ asset: index.pool.share, quote: index.pool.quote }),
  );
  const high =
    obs && obs.price > 0n
      ? ceilDiv(obs.price * (BPS + TWAP_DEVIATION), BPS)
      : 0n;
  const fits = (input: bigint) =>
    high > 0n &&
    amountOut(input, index.pool.quote, index.pool.share) >=
    mulDiv(input, Q112, high, true);
  let lo = 0n;
  let hi = minBig(pot, index.pool.quote / 100n);
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  const budget = lo;
  const quote = quotePool(snap, index, "buy", budget);
  const nav = backing(snap, index).nav;
  const effective = quote.shares > 0n ? toNum(budget) / toNum(quote.shares) : 0;
  const accretive = nav > 0 && effective > 0 && effective < nav;
  const ready =
    enabled &&
    state === "ready" &&
    inBand &&
    snap.now >= cooldownEnds &&
    budget >= index.cfg.minStrategyQuote &&
    budget > 0n;
  return {
    enabled,
    pot,
    budget,
    cooldownEnds,
    state,
    inBand,
    shares: quote.shares,
    effective,
    accretive,
    ready,
  };
}

export const shortAddress = (value: string) =>
  `${value.slice(0, 6)}…${value.slice(-4)}`;

// ───────────────────────────── demo chain ─────────────────────────────
// Built-in sample data so the app is usable before deployment. Every action below applies the
// same checks and math as the contracts, against simulated demo AMM pools.

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createUnavailableBackend(): Backend {
  const fail = async (..._args: unknown[]): Promise<never> => {
    throw new Error("err.modeNotConfigured");
  };
  return {
    mode: "live",
    predictToken: () => ZERO_ADDRESS,
    mineSalt: async () => null,
    load: fail,
    mint: fail,
    redeem: fail,
    poolTrade: fail,
    claim: fail,
    observe: fail,
    accumulate: fail,
    retire: fail,
    forward: fail,
    dispatch: fail,
    create: fail,
  };
}

// ───────────────────────────── create: plan + validation (mirrors createVault and _feeConfigs) ─────────────────────────────

export function defaultForm(snap: Snapshot | null): CreateForm {
  return {
    ...(snap?.mode === "live" && { draftId: crypto.randomUUID() }),
    name: "",
    symbol: "",
    description: "",
    picks: [],
    image: "",
    imagePreview: "",
    website: "",
    twitter: "",
    telegram: "",
    github: "",
    youtube: "",
    debox: "",
    nav: "1",
    ...sizeFields(LAUNCH_SIZE_DEFAULT, LAUNCH_POOL_DEFAULT, "1"),
    slippage: "1",
    antiFarmerMinutes: "0",
    ...FEE_PRESETS.accumulator,
    dividendToken: "usd",
    minHold: "0.001",
    minStrategy: "10",
  };
}

export function buildPlan(snap: Snapshot, form: CreateForm): CreatePlan {
  const errors = new Set<string>();
  const warnings = new Set<string>();
  const factory = snap.factory;
  const needsLiveLaunch = form.picks.some(item => !!snap.assets[low(item.asset)]?.source);
  if (snap.mode === "live" || needsLiveLaunch) errors.add("err.create.liveNotConnected");
  const navWei = parseAmount(form.nav);
  const seedShares = parseAmount(form.seed);
  const poolShares = parseAmount(form.poolShares);
  const liquidity = parseAmount(form.poolUsd);
  const budget = mulDiv(navWei, seedShares, WAD);
  if (!form.name.trim() || !form.symbol.trim()) errors.add("err.create.names");
  if (Array.from(form.symbol.trim()).length > 10)
    errors.add("err.create.symbol");
  if (!form.image) errors.add("err.create.image");
  if (LINK_KEYS.some((key) => linkBad(form[key] ?? "")))
    errors.add("err.create.links");
  if (form.picks.length === 0 || form.picks.length > MAX_ASSETS)
    errors.add("err.create.assetCount");
  const weights = form.picks.map((item) => BigInt(pctToBps(item.weight)));
  if (weights.reduce((sum, w) => sum + w, 0n) !== BPS)
    errors.add("err.create.weights");
  const rows = form.picks
    .map((item, i) => {
      const info = snap.assets[low(item.asset)];
      const part = (budget * weights[i]) / BPS;
      const amount = isUsd(snap, item.asset)
        ? part
        : info?.pool
          ? mulDiv(part, info.pool.asset, info.pool.quote)
          : 0n;
      return { asset: item.asset, amount, info };
    })
    .sort((a, b) => (low(a.asset) < low(b.asset) ? -1 : 1));
  let spot = 0n;
  const legs = rows.map((row): Leg => {
    if (
      !isUsd(snap, row.asset) &&
      row.info?.source !== "clanker-public-index" && (!row.info || row.info.issue || !row.info.pool)
    )
      errors.add("err.create.ineligible");
    if (row.amount === 0n && row.info?.source !== "clanker-public-index") errors.add("err.create.zeroAmount");
    if (isUsd(snap, row.asset)) {
      spot += row.amount;
      return { asset: row.asset, amount: row.amount, usd: row.amount };
    }
    const pool = row.info?.pool;
    if (!pool) return { asset: row.asset, amount: row.amount, usd: null };
    spot += mulDiv(row.amount, pool.quote, pool.asset);
    const cost = amountIn(row.amount, pool.quote, pool.asset);
    if (cost === null) errors.add("err.create.liquidity");
    return { asset: row.asset, amount: row.amount, usd: cost };
  });
  const basketCost = legs.reduce((sum, leg) => sum + (leg.usd ?? 0n), 0n);
  const maxUSD = ceilDiv(
    basketCost * (BPS + BigInt(pctToBps(form.slippage))),
    BPS,
  );
  if ((!needsLiveLaunch && maxUSD === 0n) || navWei === 0n || seedShares === 0n) errors.add("err.create.amount");
  if (liquidity < factory.minimumLiquidity)
    errors.add("err.create.liquidityMin");
  if (poolShares === 0n) errors.add("err.create.poolShares");
  if (seedShares <= poolShares) errors.add("err.create.seedVsPool");
  if (seedShares > factory.maxSupply) errors.add("err.create.maxSupply");
  const buy = pctToBps(form.buyTax);
  const sell = pctToBps(form.sellTax);
  const taxDuration = smallInt(parseAmount(form.taxDays, 0)) * DAY;
  const antiFarmer = smallInt(parseAmount(form.antiFarmerMinutes, 0)) * 60;
  if (!((buy >= 100 || sell >= 100) && buy <= 1000 && sell <= 1000))
    errors.add("err.create.tax");
  if (taxDuration === 0) errors.add("err.create.taxDuration");
  if (antiFarmer > taxDuration) errors.add("err.create.antiFarmer");
  const dividends = pctToBps(form.dividends);
  const lp = pctToBps(form.lp);
  const acc = pctToBps(form.acc);
  const ret = pctToBps(form.ret);
  if (dividends + lp >= 10_000) errors.add("err.create.vaultSlot");
  if (dividends + lp + acc + ret > 10_000) errors.add("err.create.split");
  const minStrategy = acc + ret > 0 ? parseAmount(form.minStrategy) : 0n;
  if (acc + ret > 0 && minStrategy === 0n) errors.add("err.create.minStrategy");
  // Minimum holding is a share of the factory's max supply, in steps of 0.0001%.
  const minHoldShares =
    dividends > 0
      ? (factory.maxSupply * parseAmount(form.minHold, 4)) / 1_000_000n
      : 0n;
  if (
    dividends > 0 &&
    (minHoldShares < factory.maxSupply / MIN_HOLD_LOW ||
      minHoldShares > factory.maxSupply / MIN_HOLD_HIGH)
  )
    errors.add("err.create.minHold");
  // The simulation pays rewards in its quote unit.
  if (dividends > 0 && form.dividendToken !== "usd")
    errors.add("err.create.rewardToken");
  const cfg: RevenueCfg = {
    buyTaxBps: buy,
    sellTaxBps: sell,
    dividendBps: dividends,
    liquidityBps: lp,
    taxDuration,
    antiFarmerDuration: antiFarmer,
    dividendToken:
      dividends > 0 && form.dividendToken === "self"
        ? FEED_SENTINEL
        : ZERO_ADDRESS,
    minimumShareBalance: minHoldShares,
    accumulationBps: acc,
    retirementBps: ret,
    minStrategyQuote: minStrategy,
  };
  const launchNav = seedShares > 0n ? toNum(spot) / toNum(seedShares) : 0;
  const price = poolShares > 0n ? toNum(liquidity) / toNum(poolShares) : 0;
  const premium = launchNav > 0 && price > 0 ? price / launchNav - 1 : 0;
  const impact = spot > 0n ? toNum(basketCost) / toNum(spot) - 1 : 0;
  if (Math.abs(premium) > 0.02)
    warnings.add(
      premium < 0 ? "warn.create.poolBelowNav" : "warn.create.poolAboveNav",
    );
  if (impact > 0.02) warnings.add("warn.create.impact");
  if (dividends > 0 && minHoldShares * 20n > seedShares)
    warnings.add("warn.create.minHoldHigh");
  const total = maxUSD + liquidity;
  if (snap.user && snap.user.usd < total) warnings.add("warn.create.balance");
  return {
    ok: errors.size === 0,
    errors: [...errors],
    warnings: [...warnings],
    budget,
    amounts: rows.map((row) => row.amount),
    legs,
    basketCost,
    maxUSD,
    liquidity,
    total,
    seedShares,
    poolShares,
    creatorShares: seedShares > poolShares ? seedShares - poolShares : 0n,
    launchNav,
    poolPrice: price,
    premium,
    cfg: errors.size === 0 ? cfg : null,
    sorted: rows.map((row) => row.asset),
    minHoldShares,
    impact,
  };
}

export const LAUNCH_SIZE_DEFAULT = "1000";

export const LAUNCH_POOL_DEFAULT = 15;

export type FeePreset = "accumulator" | "dividends" | "balanced";

export type FeeFields = Pick<
  CreateForm,
  "buyTax" | "sellTax" | "taxDays" | "dividends" | "lp" | "acc" | "ret"
>;

export const FEE_PRESETS: Record<FeePreset, FeeFields> = {
  accumulator: {
    buyTax: "2",
    sellTax: "2",
    taxDays: "30",
    dividends: "10",
    lp: "10",
    acc: "60",
    ret: "0",
  },
  dividends: {
    buyTax: "3",
    sellTax: "3",
    taxDays: "30",
    dividends: "60",
    lp: "10",
    acc: "10",
    ret: "0",
  },
  balanced: {
    buyTax: "2",
    sellTax: "2",
    taxDays: "30",
    dividends: "30",
    lp: "10",
    acc: "30",
    ret: "10",
  },
};

export type LinkKey =
  "website" | "twitter" | "telegram" | "github" | "youtube" | "debox";

export const LINK_KEYS: LinkKey[] = [
  "website",
  "twitter",
  "telegram",
  "github",
  "youtube",
  "debox",
];

export const linkBad = (value: string) =>
  !!value.trim() && !/^https?:\/\/[^\s/.]+\.[^\s]+$/i.test(value.trim());

export const trimNum = (n: number, places = 4) =>
  String(Math.round(n * 10 ** places) / 10 ** places);

/** One "how much do I put in" number → the four supply fields, with the pool priced at backing. */
export function sizeFields(
  total: string,
  poolPct: number,
  nav: string,
): Pick<CreateForm, "seed" | "poolShares" | "poolUsd"> {
  const t = Number(total);
  const n = Number(nav) > 0 ? Number(nav) : 1;
  if (!(t > 0)) return { seed: "0", poolShares: "0", poolUsd: "0" };
  const pool = (t * poolPct) / 100;
  return {
    seed: trimNum((t - pool) / n),
    poolShares: trimNum(pool / n),
    poolUsd: trimNum(pool),
  };
}
