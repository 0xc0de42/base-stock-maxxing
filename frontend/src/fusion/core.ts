import type { HostReadResult, TokenSnapshotIdentity } from "./live/hostReads";
import type { ClankerVersion } from "./live/venues/clanker-deployments";
import type { FeeMix } from "./index/feeMechanisms";

/** Exact decimal formatting for simulation amounts, independent of any chain SDK. */
export function formatUnits(value: bigint, decimals = 18): string {
  const sign = value < 0n ? "-" : "";
  const raw = (value < 0n ? -value : value).toString().padStart(decimals + 1, "0");
  if (!decimals) return sign + raw;
  const fraction = raw.slice(-decimals).replace(/0+$/, "");
  return sign + raw.slice(0, -decimals) + (fraction ? "." + fraction : "");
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

// Shared simulation models and exact-integer calculations.

// ───────────────────────────── constants ─────────────────────────────

export const WAD = 10n ** 18n;

export const BPS = 10_000n;

export const MAX_ASSETS = 10;

export const HOUR = 3_600;

export const DAY = 86_400;

export const UTC8 = 8 * HOUR;

export const MIN_HOLD_LOW = 100_000n;
// minimumShareBalance <= maxSupply / 1000
export const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;

// ───────────────────────────── types ─────────────────────────────

export type Address = `0x${string}`;

export type Tab = "discover" | "launch";

export type Kind = "season" | "kol" | "theme" | "stocks" | "community";

export type Group = "bluechip" | "stock" | "graduate";

export type Params = Record<string, string | number>;

export type Route = "vault" | "pool";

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
  capability?: {
    inKind: "unknown" | "available" | "unavailable";
    quote: "unknown" | "available" | "unavailable";
    reason?: string;
    block?: number;
  };
  catalogMetrics?: {
    source: "clanker";
    observedAt: number;
    marketUpdatedAt?: number;
    priceUsd?: number;
    supplyValueUsd?: number;
    volume24hUsd?: number;
    changes?: Array<number | null>;
  };
  catalogNote?: string;
  statsUnit?: string;
  statsBlock?: number;
  version?: ClankerVersion;
  source?: "clanker-public-index" | "stock-catalog" | "fusion-registry" | "operator-manifest";
  trending?: {
    creator?: string | null;
    createdAt?: string | null;
    pair?: string | null;
    changes?: Array<number | null>;
    volume?: number | null;
    liquidity?: number | null;
  };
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

/** Reads the shell and one opened market. Tables read their rows from the server instead. */
export interface Backend {
  loadShell(account?: Address, signal?: AbortSignal): Promise<HostReadResult<Snapshot>>;
  loadTokenSnapshot(
    identity: TokenSnapshotIdentity,
    account?: Address,
    signal?: AbortSignal,
  ): Promise<HostReadResult<Snapshot>>;
  /** Resume submitted operations for this wallet using reads only. */
  resumeTransactions(account: Address): void;
}

export const low = (value: string) => value.toLowerCase();

export const same = (a?: string, b?: string) => !!a && !!b && low(a) === low(b);

export const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

export const mulDiv = (a: bigint, b: bigint, c: bigint, up = false) =>
  c === 0n ? 0n : up ? ceilDiv(a * b, c) : (a * b) / c;

export const toNum = (value: bigint, decimals = 18) => parseFloat(formatUnits(value, decimals));

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export const smallInt = (value: bigint) => parseInt(value.toString(), 10);

// demo AMM router math, 0.25% fee.
export function amountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint) {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const withFee = amountIn * 9975n;
  return (withFee * reserveOut) / (reserveIn * 10_000n + withFee);
}

export function amountIn(out: bigint, reserveIn: bigint, reserveOut: bigint): bigint | null {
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
    BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0")
  );
}

export const pctToBps = (text: string) => smallInt(parseAmount(text, 2));

export const isUsd = (snap: Snapshot, asset: Address) => same(asset, snap.factory.usd);

export const spotQ112 = (pool: Reserves) => (pool.asset === 0n ? 0n : (pool.quote << 112n) / pool.asset);

export const assetValue = (snap: Snapshot, asset: Address, amount: bigint) => {
  if (isUsd(snap, asset)) return amount;
  const pool = snap.assets[low(asset)]?.pool;
  return pool && pool.asset > 0n ? mulDiv(amount, pool.quote, pool.asset) : 0n;
};

// previewDeposit (ceil) and previewRedeem (floor).
export const proportional = (index: IndexState, shares: bigint, up: boolean) =>
  index.collateral.map((amount) => mulDiv(amount, shares, index.outstanding, up));

export function backing(snap: Snapshot, index: IndexState) {
  const collateralWei = index.assets.reduce((sum, asset, i) => sum + assetValue(snap, asset, index.collateral[i]), 0n);
  const strategyWei = index.accCash + index.retCash + index.pending.acc + index.pending.ret;
  const collateral = toNum(collateralWei);
  const strategy = toNum(strategyWei);
  const total = collateral + strategy;
  const outstanding = toNum(index.outstanding);
  const weights = index.assets.map((asset, i) =>
    collateral > 0 ? toNum(assetValue(snap, asset, index.collateral[i])) / collateral : 0,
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

// The vault's _splitRevenue, with remainders carried, for the demo dispatch.
export function splitVaultRevenue(cfg: RevenueCfg, excess: bigint) {
  const strategyBps = BigInt(cfg.accumulationBps + cfg.retirementBps);
  if (strategyBps === 0n) return { creator: excess, acc: 0n, ret: 0n };
  const vaultBps = BigInt(10_000 - cfg.dividendBps - cfg.liquidityBps);
  const strategies = (excess * strategyBps) / vaultBps;
  const acc = (strategies * BigInt(cfg.accumulationBps)) / strategyBps;
  return { creator: excess - strategies, acc, ret: strategies - acc };
}

export const shortAddress = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

// ───────────────────────────── demo chain ─────────────────────────────
// Built-in sample data so the app is usable before deployment. Every action below applies the
// same checks and math as the contracts, against simulated demo AMM pools.

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function defaultForm(snap: Snapshot | null): CreateForm {
  return {
    ...(snap && { draftId: crypto.randomUUID() }),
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

export const LAUNCH_SIZE_DEFAULT = "1000";

export const LAUNCH_POOL_DEFAULT = 15;

export type FeePreset = "accumulator" | "dividends" | "balanced";

export type FeeFields = Pick<CreateForm, "buyTax" | "sellTax" | "taxDays" | "dividends" | "lp" | "acc" | "ret">;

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

export type LinkKey = "website" | "twitter" | "telegram" | "github" | "youtube" | "debox";

export const LINK_KEYS: LinkKey[] = ["website", "twitter", "telegram", "github", "youtube", "debox"];

export const linkBad = (value: string) => !!value.trim() && !/^https?:\/\/[^\s/.]+\.[^\s]+$/i.test(value.trim());

export const trimNum = (n: number, places = 4) => String(Math.round(n * 10 ** places) / 10 ** places);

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
