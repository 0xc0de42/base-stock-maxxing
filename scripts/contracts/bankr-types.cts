export interface KnobRange {
  min: bigint;
  max: bigint;
  dflt: bigint;
}
export type KnobName =
  | "steadyPips"
  | "startPips"
  | "decaySecs"
  | "holdersBps"
  | "autoLpBps"
  | "vestBps"
  | "vestedTotalBps"
  | "supply"
  | "capSecs"
  | "devBuyMaxBps";
export interface PadTerms {
  steadySharesWad: bigint[];
  decay: { on: boolean; autoLpBps: bigint; sharesWad: bigint[] };
}
export interface Pad {
  flags: bigint;
  ranges: KnobRange[];
  terms: PadTerms;
}
export interface RegistryPad {
  operator: string;
  signer: string;
  paused: boolean;
  vanity: { nibbles: bigint; suffix: bigint };
}
export interface QuoteTerms {
  allowed: boolean;
  mode: bigint;
  decimals: bigint;
  compoundFloor: bigint;
  compoundCap: bigint;
}
export interface PadQuoteTerms {
  ownAmounts: boolean;
  compoundFloor: bigint;
  compoundCap: bigint;
}
export interface BankrPolicySnapshot {
  pad: Pad;
  limits: KnobRange[];
  allowedFlags: bigint;
  registered: RegistryPad;
  quoteTerms: QuoteTerms;
  quoteAllowed: boolean;
  padCount: bigint;
  paused: boolean;
  gated: boolean;
}
export interface BankrPlanInput {
  factory: string;
  creator: string;
  launch: {
    name: string;
    symbol: string;
    salt: string;
    metadataURI?: string;
    seedShares: unknown;
    minCreatorShares: unknown;
    quoteBudget?: unknown;
    deadline?: unknown;
    maxSupply?: unknown;
  };
  bankr: {
    expectedStartTick: number;
    poolShares: unknown;
    curveId?: unknown;
    buyFeePips?: unknown;
    sellFeePips?: unknown;
    holdersBps?: unknown;
    autoLpBps?: unknown;
    devBuyMinOut?: unknown;
    authorization?: { nonce: string; deadline: string; signature: string };
    priceAttestation?: {
      priceUsdE18: string;
      observedAt: string;
      expiresAt: string;
      signature: string;
    };
  };
}
export interface BankrReport extends Record<string, unknown> {
  planStatus: string;
  blockers: { code: string; detail: unknown }[];
  preflight?: Record<string, unknown>;
}
