import type { AbstractProvider, Signer } from "ethers";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;
export type Venue = "clanker" | "bankr";
export interface BlockRef { number: number; hash: string; timestamp: number }
export interface DeploymentManifest {
  schemaVersion?: number;
  executionVersion?: 2;
  executionEnabled?: boolean;
  venue: Venue;
  chainId: number;
  settlementToken: Address;
  usdtRouter?: Address;
  quickBuyRouter?: Address;
  maxSupply: string;
  deploymentBlock?: number;
  block?: { number: number; hash?: string; timestamp?: number };
  receipts?: Array<{ contract: string; blockNumber: number; address?: string }>;
  contracts: { factory: Address; implementation: Address; adapter: Address; executor: Address; guard: Address; inventory: Address };
  native: Record<string, string>;
  allowedHooks?: Address[];
  referenceFee?: number;
  launchpadId?: string;
  assets?: Array<{ address: Address; routes?: PoolKey[]; label?: string; exactTransferReviewed?: boolean; assetClass?: "stock" | "crypto"; issuer?: string }>;
}
export interface DeploymentConfiguration {
  schemaVersion: 2;
  indexDeployment?: import("../index/types").IndexDeployment;
  defaultVenue: Venue;
  deployments: Partial<Record<Venue, DeploymentManifest>>;
}
export interface TokenMeta { address: Address; decimals: number; symbol: string; name: string }
export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
export type ExecutionRoute = { kind: "v4"; pools: PoolKey[] } | { kind: "v3"; tokens: Address[]; fees: number[] };
export interface RevenueConfig { denominator: number; accumulation: number; retirement: number; minStrategyQuote: bigint }
export interface Basket { assets: Address[]; amounts: bigint[]; routes: PoolKey[][]; executionRoutes?: ExecutionRoute[] }
export interface LaunchConfig {
  name: string; symbol: string; metadataURI: string; salt: Hex; maxSupply: bigint;
  seedShares: bigint; minCreatorShares: bigint; quoteBudget: bigint; deadline: bigint; protocolData: Hex;
}
export interface LaunchDraft {
  name: string; symbol: string; metadataURI: string; salt?: Hex;
  seedShares: bigint; minCreatorShares: bigint; quoteBudget: bigint; deadline?: bigint;
  basket: Basket; revenue: RevenueConfig; mode: "inKind" | "withQuote"; maxQuote?: bigint;
  venueOptions: Record<string, unknown>;
}
export interface ReadinessIssue { code: string; message: string }
export interface NativeLaunchPlan {
  venue: Venue; chainId: number; factory: Address; creator: Address; block: BlockRef;
  launchConfig: LaunchConfig; predictedVault: Address; predictedToken: Address;
  nativeValue: bigint; blockers: ReadinessIssue[]; warnings: ReadinessIssue[];
  details?: Record<string, unknown>;
}
export interface VenueContext { provider: AbstractProvider; manifest: DeploymentManifest; account: Address; block?: BlockRef; deployments?: DeploymentManifest[] }
export interface HolderReward { token: TokenMeta; amount: bigint }
export interface HolderRewards {
  tracker: Address; rewards: HolderReward[]; eligible?: boolean; excluded?: boolean;
  warnings?: ReadinessIssue[];
}
export interface VenueAdapter {
  venue: Venue;
  prepareLaunch(context: VenueContext, draft: LaunchDraft): Promise<NativeLaunchPlan>;
  readRewards?(context: VenueContext, token: Address, block?: BlockRef): Promise<HolderRewards>;
  /** Venue implementation must verify tracker binding and a payout only to context.account. */
  rewardClaim?(context: VenueContext, token: Address): Promise<UnsignedCall>;
}
export interface RevenueAmounts { creator: bigint; accumulation: bigint; retirement: bigint }
export interface LiveMarket {
  metadataURI?: string;
  issuanceModel?: "deposit";
  valuation?: import("./valuation").SpotValuation;
  factory?: Address; launchTimestamp?: number;
  venue: Venue; vault: Address; token: TokenMeta; creator: Address; launchBlock: number; launchedAt?: number;
  assets: TokenMeta[]; collateral: bigint[]; routes: Record<string, PoolKey[]>;
  executionRoutes?: Record<string, ExecutionRoute>;
  pool: PoolKey; maxSupply: bigint; outstanding: bigint; inventory: bigint;
  creatorCredit: bigint; accumulationCash: bigint; retirementCash: bigint; pending: RevenueAmounts;
  unclaimedRevenue: bigint | null; revenue: RevenueConfig; lastAccumulation: number; lastRetirement: number;
  buyFeeBps: number; closed: boolean; userShares?: bigint; warnings: ReadinessIssue[];
}
export interface LiveSnapshot {
  deployments?: Partial<Record<Venue, LiveSnapshot>>;
  registeredTokens?: Address[];
  issuanceModel?: "deposit";
  venue: Venue; chainId: number; factory: Address; block: BlockRef; quote: TokenMeta;
  markets: LiveMarket[]; account?: Address; quoteBalance?: bigint; nativeBalance?: bigint; warnings: ReadinessIssue[];
}
export type ActionRequest =
  | { kind: "depositInKind"; vault: Address; shares: bigint; caps?: bigint[]; maxStrategyQuote?: bigint }
  | { kind: "redeemInKind"; vault: Address; shares: bigint; minima?: bigint[]; minQuote?: bigint }
  | { kind: "depositQuote"; vault: Address; shares: bigint; maxQuote: bigint }
  | { kind: "redeemQuote"; vault: Address; shares: bigint; minQuote: bigint }
  | { kind: "depositUsdt"; vault: Address; shares: bigint; quoteBudget: bigint; maxUsdt: bigint }
  | { kind: "redeemUsdt"; vault: Address; shares: bigint; minUsdt: bigint }
  | { kind: "poolBuy" | "poolSell"; vault: Address; amountIn: bigint; minOut: bigint }
  | { kind: "claimRevenue" | "forwardRevenue" | "forwardNativeRevenue"; vault: Address }
  | { kind: "accumulate"; vault: Address; scaleWad: bigint }
  | { kind: "retire"; vault: Address; budget: bigint }
  | { kind: "claimRewards"; vault: Address };
export interface UnsignedCall { to: Address; data: Hex; value: bigint; gasLimit?: bigint }
export interface ApprovalRequirement { token: TokenMeta; spender: Address; amount: bigint; balance: bigint; allowance: bigint }
export interface PlanBinding { account: Address; chainId: number; factory: Address; block: BlockRef; expiresAt: number; requestHash: string }
export interface ActionPreview {
  collateral?: bigint[]; strategyQuote?: bigint; expectedQuote?: bigint; expectedShares?: bigint;
  expectedUsdt?: bigint;
  highPriceE36?: bigint; maxQuoteInput?: bigint;
}
export interface PreparedAction {
  id: string; kind: ActionRequest["kind"] | "create"; binding: PlanBinding;
  request?: ActionRequest; transaction: UnsignedCall; approvals: ApprovalRequirement[];
  preview: ActionPreview; simulation: "passed" | "needs-approval" | "blocked";
  blockers: ReadinessIssue[]; warnings: ReadinessIssue[];
  nativePlan?: NativeLaunchPlan; draft?: LaunchDraft; quoteOnly?: boolean;
}
export type ProgressStage = "validating" | "approving" | "approval_confirming" | "simulating" | "writing" | "confirming" | "success" | "replaced" | "cancelled" | "failed";
export type TransactionStatus = "confirmed" | "reverted" | "replaced" | "cancelled";
export interface Progress {
  stage: ProgressStage; hash?: string; token?: Address; message?: string;
  /** Terminal status of the wallet operation; never infer success from a different-call replacement. */
  transactionStatus?: TransactionStatus;
  /** Original submitted hash superseded by hash, when the wallet replaces its nonce. */
  replacedHash?: string;
}
export interface ExecutionResult { hash: string; blockNumber: number; gasUsed: bigint; replacedHash?: string; createdVault?: Address; createdToken?: Address }
export type SignerResolver = () => Promise<Signer>;
