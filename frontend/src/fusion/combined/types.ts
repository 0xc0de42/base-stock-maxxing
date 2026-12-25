import type { Option, Result } from "@fusion/catalog-contracts";
import type { Address, LinkKey } from "../core";

/* What the combined-launch (Plan B) components consume.
 *
 * Components consume these shapes as props. The hooks on `CombinedPort` implement
 * capability and policy resolution, eligibility, validation, quotes, execution, recovery and detail reads.
 * No production runtime provides a combined port yet, so A3 runtimes keep their existing flows and
 * combined surfaces stay unreachable. Fields marked "pending contract" depend on Plan B evidence. */

/** The launch flow a runtime supports, declared by the runtime rather than inferred from optional clients. */
export type LaunchCapability =
  | { kind: "combined"; port: CombinedPort }
  | { kind: "legacy-deposit" }
  | { kind: "legacy-native" }
  | { kind: "legacy-demo" };

export interface TokenAmount {
  amount: bigint;
  decimals: number;
  symbol: string;
}
export type Availability = { status: "available" } | { status: "unavailable"; reason: string };
export interface TokenIdentity {
  address: Address;
  symbol: string;
}

// ── Draft: interaction state the UI persists. Defaults stay symbolic until the policy resolves them. ──

export type ImageChoice =
  { kind: "none" } | { kind: "published"; uri: string; preview: string } | { kind: "url"; text: string };
export type FeeChoice = { kind: "policy-default" } | { kind: "preset"; bps: number } | { kind: "custom"; text: string };
export type AmountChoice = { kind: "policy-default" } | { kind: "custom"; text: string };

export interface CombinedDraft {
  name: string;
  /** Community token (C) symbol. The portfolio (F) symbol is derived by the naming policy. */
  symbol: string;
  description: string;
  image: ImageChoice;
  links: Partial<Record<LinkKey, string>>;
  /** Selected stocks in selection order, excluding the pinned community token. */
  stocks: ReadonlyArray<{ address: Address; weightBps: number }>;
  /** The market quote (Q) the user chose. None means the policy suggestion applies. */
  quote: Option<Address>;
  funding: AmountChoice;
  fee: FeeChoice;
  slippage: AmountChoice;
}

// ── Policy and derived values, resolved for the active chain and deployment. ──

export interface CombinedPolicy {
  /** Pinned community token share of the initial spend. */
  communityAllocationBps: number;
  stockCount: { min: number; max: number };
  fee: { presetsBps: readonly number[]; minBps: number; maxBps: number; defaultBps: number };
  funding: { min: TokenAmount; max: TokenAmount; default: TokenAmount };
  slippage: { defaultBps: number; maxBps: number };
  metadata: { upload: Availability; imageUrl: Availability };
  /** Fee policy after the final redemption closes the vault. Pending contract: shown verbatim when supplied. */
  closureDisclosure: Option<string>;
}

export type DraftField =
  | "name"
  | "symbol"
  | "description"
  | "image"
  | "links"
  | "stocks"
  | "weights"
  | "quote"
  | "funding"
  | "fee"
  | "slippage";
export interface DraftIssue {
  field: DraftField;
  code: string;
  message: string;
}

export type StockEligibility =
  | { status: "checking" }
  | { status: "supported"; canQuote: boolean }
  | { status: "unavailable"; reason: string; retryable: boolean };

/** Illustrative split of the trading tax for the current fee, computed from the policy. */
export interface FeeDisclosure {
  taxBps: number;
  exampleVolumeUsd: number;
  protocolUsd: number;
  portfolioUsd: number;
  rewardSymbol: string;
}

export interface DerivedLaunch {
  portfolioSymbol: Result<string, string>;
  /** Eligible selected stocks that may quote the community market, in policy order. */
  quoteCandidates: readonly TokenIdentity[];
  suggestedQuote: Option<Address>;
  funding: Result<TokenAmount, string>;
  fee: Result<FeeDisclosure, string>;
  slippageBps: Result<number, string>;
}

// ── Transaction flow shared by launch, deposit and redeem. The port owns transitions. ──

export type StaleCause = "expired" | "inputs" | "account" | "chain" | "deployment" | "policy";

export type FlowState<P> =
  | { step: "wallet"; need: "connect" | "switch-network" }
  | { step: "blocked"; reason: string }
  | { step: "ready" }
  | { step: "preparing" }
  | { step: "prepared"; prepared: P; approval: "not-needed" | "required"; notice: Option<string> }
  | { step: "stale"; prepared: P; cause: StaleCause }
  | { step: "approving"; prepared: P }
  | { step: "signing"; prepared: P }
  | { step: "confirming"; prepared: P; hash: string }
  | { step: "verifying"; prepared: P; hash: string }
  /** A submitted transaction whose receipt could not be read. Only a status check may follow. */
  | { step: "pending"; hash: string; reason: string }
  | { step: "failed"; message: string; recover: "prepare" | "check-status" };

export interface FlowActions {
  prepare(): void;
  approve(): void;
  submit(): void;
  checkStatus(): void;
}

export interface PreparedAsset {
  token: TokenIdentity;
  role: "community" | "quote" | "stock";
  estimated: TokenAmount;
  minimum: TokenAmount;
}

export interface PreparedLaunch {
  portfolio: { symbol: string; predicted: Option<Address> };
  community: { symbol: string; predicted: Option<Address> };
  quote: TokenIdentity;
  maxSpend: TokenAmount;
  estimatedBacking: TokenAmount;
  shares: { estimated: TokenAmount; minimum: TokenAmount };
  assets: readonly PreparedAsset[];
  taxBps: number;
  slippageBps: number;
  nativeFee: Option<TokenAmount>;
  gas: Option<TokenAmount>;
  priceImpactBps: Option<number>;
  /** Refund currency/amount where the route can return unspent funding. */
  refund: Option<TokenAmount>;
  expiresAtMs: number;
  /** Pool key and routes for verification; collapsed by default. */
  diagnostics: Option<ReadonlyArray<{ label: string; value: string }>>;
}

export interface VerifiedLaunch {
  chainId: number;
  factory: Address;
  portfolio: Address;
  community: Address;
  quote: Address;
  transaction: string;
}

export type CombinedLaunchModel =
  | { status: "loading" }
  | { status: "unavailable"; reason: string }
  | {
      status: "ready";
      policy: CombinedPolicy;
      derived: DerivedLaunch;
      issues: readonly DraftIssue[];
      /** Keyed by lowercase stock address. */
      eligibility: Readonly<Record<string, StockEligibility>>;
      review: FlowState<PreparedLaunch> | { step: "verified"; launch: VerifiedLaunch };
      actions: FlowActions & { refreshEligibility(): void };
    };

// ── Portfolio detail for a combined launch. ──

export type Valuation =
  | { kind: "complete"; usd: number }
  | { kind: "partial"; usd: number; missing: readonly string[] }
  | { kind: "unavailable"; reason: string };

export interface CombinedHolding {
  token: TokenIdentity;
  role: "community" | "quote" | "stock";
  units: TokenAmount;
  value: Option<number>;
  weightBps: Option<number>;
}

export interface CombinedDetail {
  portfolio: TokenIdentity & { name: string };
  community: TokenIdentity;
  quote: TokenIdentity;
  state: "open" | "closed";
  navPerShare: Valuation;
  totalBacking: Valuation;
  outstanding: TokenAmount;
  /** None without a connected wallet on the configured network. */
  userShares: Option<TokenAmount>;
  holdings: readonly CombinedHolding[];
  market: {
    taxBps: number;
    price: Option<{ value: number; unit: string }>;
    volume24hUsd: Option<number>;
    tradeUrl: Option<string>;
  };
  /** Measured escrow observations. None when the deployment cannot read them. */
  rewards: Option<{ pending: Option<TokenAmount>; collected: Option<TokenAmount>; observedAtMs: number }>;
  capabilities: { deposit: Availability; redeemInKind: Availability; redeemUsdc: Availability };
  observedAtMs: number;
}

export type DetailIntent =
  { kind: "deposit"; usdc: string } | { kind: "redeem"; shares: string; receive: "in-kind" | "usdc" };

export interface PreparedDetailAction {
  pay: TokenAmount;
  receive: ReadonlyArray<{ token: TokenIdentity; estimated: TokenAmount; minimum: TokenAmount }>;
  gas: Option<TokenAmount>;
  costs: Option<ReadonlyArray<{ label: string; amount: TokenAmount }>>;
  expiresAtMs: number;
}

export type CombinedDetailModel =
  | { status: "loading" }
  | { status: "unavailable"; reason: string }
  | { status: "ready"; detail: CombinedDetail; refresh(): void };

export type DetailActionModel = {
  state: FlowState<PreparedDetailAction> | { step: "done"; hash: string };
  actions: FlowActions;
};

/** Combined-launch hooks. Call them unconditionally inside components mounted for a combined capability. */
export interface CombinedPort {
  useLaunch(draft: CombinedDraft): CombinedLaunchModel;
  /** Publish identity artwork through the configured metadata adapter. */
  uploadImage(file: File): Promise<Result<{ uri: string }, { code: string; message: string }>>;
  useDetail(portfolio: Address): CombinedDetailModel;
  useDetailAction(portfolio: Address, intent: DetailIntent): DetailActionModel;
  /** True when this token is a combined-launch portfolio share that the port can read. */
  ownsPortfolio(portfolio: Address): boolean;
}
