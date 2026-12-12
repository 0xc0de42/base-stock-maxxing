/* Deterministic stand-in for Codex's combined-launch hooks, for UI captures only. Its policy numbers,
 * quotes and outcomes are fixtures: they prove rendering and state handling, not Plan B behaviour. */
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { Address } from "../../../frontend/src/fusion/core";
import type {
  CombinedDetail, CombinedDetailModel, CombinedDraft, CombinedLaunchModel, CombinedPolicy, CombinedPort, DetailActionModel, DetailIntent, DraftIssue,
  FeeDisclosure, FlowState, PreparedDetailAction, PreparedLaunch, StockEligibility, TokenAmount, TokenIdentity, VerifiedLaunch,
} from "../../../frontend/src/fusion/combined/types";

export interface FixtureScenario {
  policy: "ready" | "loading" | "unavailable";
  wallet: "connected" | "disconnected" | "wrong-network";
  /** Stock symbols with unavailable execution, retryable read errors, or no quote eligibility. */
  unavailable: string[]; retryable: string[]; nonQuote: string[];
  checkingMs: number;
  upload: "ok" | "unavailable";
  approval: boolean;
  outcome: "verified" | "pending" | "rejected";
  expireAfterMs: number;
  detail: "open" | "closed" | "partial" | "no-rewards";
}
export const DEFAULT_SCENARIO: FixtureScenario = {
  policy: "ready", wallet: "connected", unavailable: [], retryable: [], nonQuote: [], checkingMs: 300, upload: "ok",
  approval: true, outcome: "verified", expireAfterMs: 0, detail: "open",
};
export interface Hooks {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
}
type Stock = { address: Address; symbol: string; decimals: number };
type ReviewFlow = FlowState<PreparedLaunch> | { step: "verified"; launch: VerifiedLaunch };

const USDC = (amount: bigint): TokenAmount => ({ amount, decimals: 6, symbol: "USDC" });
const POLICY = (scenario: FixtureScenario): CombinedPolicy => ({
  communityAllocationBps: 1000, stockCount: { min: 1, max: 9 },
  fee: { presetsBps: [100, 200, 300, 500, 1000], minBps: 100, maxBps: 1000, defaultBps: 200 },
  funding: { min: USDC(25_000_000n), max: USDC(10_000_000_000n), default: USDC(100_000_000n) },
  slippage: { defaultBps: 100, maxBps: 500 },
  metadata: { upload: scenario.upload === "ok" ? { status: "available" } : { status: "unavailable", reason: "the metadata adapter is not configured for this deployment." }, imageUrl: { status: "available" } },
  closureDisclosure: none(),
});
export const FIXTURE_PORTFOLIO = "0x00000000000000000000000000000000000f0b07" as Address;
const FIXTURE_COMMUNITY = "0x00000000000000000000000000000000000c0b07" as Address;

function decimal(text: string, places: number): Option<bigint> {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!match || (match[2] ?? "").length > places) return none();
  return some(BigInt(match[1] + (match[2] ?? "").padEnd(places, "0")));
}

function derive(draft: CombinedDraft, policy: CombinedPolicy, eligibility: Record<string, StockEligibility>, stocks: Stock[]) {
  const symbol = draft.symbol.trim();
  const portfolioSymbol: Result<string, string> = !symbol ? err("Enter a ticker.")
    : /^[A-Za-z0-9]{1,10}$/.test(symbol) ? ok(`f${symbol}`) : err("Use 1–10 letters or digits for the ticker.");
  const candidates: TokenIdentity[] = draft.stocks.flatMap(stock => {
    const result = eligibility[stock.address.toLowerCase()];
    const known = stocks.find(item => item.address.toLowerCase() === stock.address.toLowerCase());
    return result?.status === "supported" && result.canQuote && known ? [{ address: known.address, symbol: known.symbol }] : [];
  });
  const nvda = candidates.find(token => token.symbol === "NVDAc");
  const fundingRaw = draft.funding.kind === "policy-default" ? some(policy.funding.default.amount) : decimal(draft.funding.text, 6);
  const funding: Result<TokenAmount, string> = fundingRaw.kind === "none" ? err("Enter a USDC amount with up to 6 decimals.")
    : fundingRaw.value < policy.funding.min.amount || fundingRaw.value > policy.funding.max.amount ? err("Choose between 25 and 10,000 USDC.") : ok(USDC(fundingRaw.value));
  const feeBps = draft.fee.kind === "policy-default" ? some(policy.fee.defaultBps) : draft.fee.kind === "preset" ? some(draft.fee.bps)
    : (() => { const parsed = decimal(draft.fee.text, 2); return parsed.kind === "some" ? some(Number(parsed.value)) : none<number>(); })();
  const quoteSymbol = draft.quote.kind === "some" ? candidates.find(token => token.address.toLowerCase() === (draft.quote.kind === "some" ? draft.quote.value.toLowerCase() : ""))?.symbol : undefined;
  const fee: Result<FeeDisclosure, string> = feeBps.kind === "none" || feeBps.value < policy.fee.minBps || feeBps.value > policy.fee.maxBps
    ? err("Choose a fee between 1% and 10%.")
    : ok({ taxBps: feeBps.value, exampleVolumeUsd: 100, protocolUsd: Math.min(1, Math.max(0.5, feeBps.value / 1000)),
      portfolioUsd: feeBps.value / 100 - Math.min(1, Math.max(0.5, feeBps.value / 1000)), rewardSymbol: quoteSymbol ?? nvda?.symbol ?? candidates[0]?.symbol ?? "—" });
  const slippageRaw = draft.slippage.kind === "policy-default" ? some(BigInt(policy.slippage.defaultBps)) : decimal(draft.slippage.text, 2);
  const slippageBps: Result<number, string> = slippageRaw.kind === "none" || slippageRaw.value > BigInt(policy.slippage.maxBps) ? err("Use 0–5% slippage.") : ok(Number(slippageRaw.value));
  return { portfolioSymbol, quoteCandidates: candidates, suggestedQuote: nvda ? some(nvda.address) : candidates[0] ? some(candidates[0].address) : none(), funding, fee, slippageBps };
}

function issuesOf(draft: CombinedDraft, derived: ReturnType<typeof derive>, policy: CombinedPolicy): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!draft.name.trim()) issues.push({ field: "name", code: "NAME_REQUIRED", message: "Enter a name." });
  if (derived.portfolioSymbol.kind === "error") issues.push({ field: "symbol", code: "SYMBOL_INVALID", message: derived.portfolioSymbol.error });
  if (draft.image.kind === "none") issues.push({ field: "image", code: "IMAGE_REQUIRED", message: "Add artwork or a published image URL." });
  if (draft.image.kind === "url" && !/^(https:\/\/|ipfs:\/\/)\S+$/.test(draft.image.text)) issues.push({ field: "image", code: "IMAGE_URL", message: "Use an HTTPS or IPFS image URL." });
  if (!draft.stocks.length) issues.push({ field: "stocks", code: "STOCKS_REQUIRED", message: "Select at least one stock." });
  const total = draft.stocks.reduce((sum, stock) => sum + stock.weightBps, policy.communityAllocationBps);
  if (draft.stocks.length && total !== 10_000) issues.push({ field: "weights", code: "WEIGHTS_TOTAL", message: `Allocate the remaining ${(10_000 - total) / 100}% so the basket totals 100%.` });
  if (draft.stocks.some(stock => stock.weightBps === 0)) issues.push({ field: "weights", code: "WEIGHT_ZERO", message: "Every selected stock needs a positive weight." });
  if (derived.funding.kind === "error") issues.push({ field: "funding", code: "FUNDING", message: derived.funding.error });
  if (derived.fee.kind === "error") issues.push({ field: "fee", code: "FEE", message: derived.fee.error });
  if (derived.slippageBps.kind === "error") issues.push({ field: "slippage", code: "SLIPPAGE", message: derived.slippageBps.error });
  return issues;
}

function prepare(draft: CombinedDraft, derived: ReturnType<typeof derive>, stocks: Stock[], policy: CombinedPolicy, expireAfterMs: number): PreparedLaunch {
  const funding = derived.funding.kind === "ok" ? derived.funding.value.amount : 0n;
  const backing = funding * 985n / 1000n;
  const slippage = BigInt(derived.slippageBps.kind === "ok" ? derived.slippageBps.value : 100);
  const minimum = (amount: bigint) => amount * (10_000n - slippage) / 10_000n;
  const quote = draft.quote.kind === "some" ? stocks.find(stock => stock.address.toLowerCase() === (draft.quote.kind === "some" ? draft.quote.value.toLowerCase() : "")) : undefined;
  const communityAmount = funding * BigInt(policy.communityAllocationBps) * 4_000_000_000n;
  const assets = [
    { token: { address: FIXTURE_COMMUNITY, symbol: draft.symbol.trim() }, role: "community" as const,
      estimated: { amount: communityAmount, decimals: 18, symbol: draft.symbol.trim() }, minimum: { amount: minimum(communityAmount), decimals: 18, symbol: draft.symbol.trim() } },
    ...draft.stocks.map(item => {
      const stock = stocks.find(candidate => candidate.address.toLowerCase() === item.address.toLowerCase())!;
      const units = funding * BigInt(item.weightBps) * 10n ** BigInt(stock.decimals) / 10_000n / 250_000_000n;
      return { token: { address: stock.address, symbol: stock.symbol }, role: quote && quote.address === stock.address ? "quote" as const : "stock" as const,
        estimated: { amount: units, decimals: stock.decimals, symbol: stock.symbol }, minimum: { amount: minimum(units), decimals: stock.decimals, symbol: stock.symbol } };
    }),
  ];
  const portfolio = derived.portfolioSymbol.kind === "ok" ? derived.portfolioSymbol.value : "";
  return {
    portfolio: { symbol: portfolio, predicted: some(FIXTURE_PORTFOLIO) }, community: { symbol: draft.symbol.trim(), predicted: some(FIXTURE_COMMUNITY) },
    quote: { address: quote?.address ?? FIXTURE_COMMUNITY, symbol: quote?.symbol ?? "—" }, maxSpend: USDC(funding), estimatedBacking: USDC(backing),
    shares: { estimated: { amount: backing * 10n ** 12n, decimals: 18, symbol: portfolio }, minimum: { amount: minimum(backing) * 10n ** 12n, decimals: 18, symbol: portfolio } },
    assets, taxBps: derived.fee.kind === "ok" ? derived.fee.value.taxBps : 0, slippageBps: Number(slippage), nativeFee: none(), gas: none(), priceImpactBps: some(35),
    refund: some(USDC(funding - backing)), expiresAtMs: Date.now() + (expireAfterMs || 120_000),
    diagnostics: some([{ label: "Pool key", value: "fixture-pool-key" }, { label: "Route", value: "USDC → stocks (fixture)" }]),
  };
}

function fixtureDetail(scenario: FixtureScenario, stocks: Stock[]): CombinedDetail {
  const find = (symbol: string) => { const stock = stocks.find(item => item.symbol === symbol); if (!stock) throw Error(`Missing fixture stock ${symbol}`); return stock; };
  const nvda = find("NVDAc"), aapl = find("AAPLc");
  const closed = scenario.detail === "closed", partial = scenario.detail === "partial";
  const units = (stock: Stock, amount: string) => ({ amount: BigInt(amount) * 10n ** BigInt(stock.decimals - 4), decimals: stock.decimals, symbol: stock.symbol });
  const now = Date.now();
  return {
    portfolio: { address: FIXTURE_PORTFOLIO, symbol: "fROBOT", name: "Robot" }, community: { address: FIXTURE_COMMUNITY, symbol: "ROBOT" }, quote: { address: nvda.address, symbol: nvda.symbol },
    state: closed ? "closed" : "open",
    navPerShare: closed ? { kind: "unavailable", reason: "No shares outstanding." } : partial ? { kind: "partial", usd: 0.9, missing: ["AAPLc"] } : { kind: "complete", usd: 1.0215 },
    totalBacking: closed ? { kind: "complete", usd: 0 } : partial ? { kind: "partial", usd: 88.65, missing: ["AAPLc"] } : { kind: "complete", usd: 100.62 },
    outstanding: { amount: closed ? 0n : 985n * 10n ** 17n, decimals: 18, symbol: "fROBOT" },
    userShares: scenario.wallet === "connected" ? some({ amount: closed ? 0n : 985n * 10n ** 17n, decimals: 18, symbol: "fROBOT" }) : none(),
    holdings: closed ? [] : [
      { token: { address: FIXTURE_COMMUNITY, symbol: "ROBOT" }, role: "community", units: { amount: 400n * 10n ** 18n, decimals: 18, symbol: "ROBOT" }, value: some(9.84), weightBps: some(978) },
      { token: { address: nvda.address, symbol: nvda.symbol }, role: "quote", units: units(nvda, "2381"), value: some(44.8), weightBps: some(4452) },
      { token: { address: aapl.address, symbol: aapl.symbol }, role: "stock", units: units(aapl, "2010"), value: partial ? none() : some(45.98), weightBps: partial ? none() : some(4570) },
    ],
    market: { taxBps: 200, price: some({ value: 0.00041, unit: "NVDAc" }), volume24hUsd: some(1234.5), tradeUrl: some("https://fixture.test/trade/robot") },
    rewards: scenario.detail === "no-rewards" ? none() : some({ pending: some({ amount: 12n * 10n ** 4n, decimals: nvda.decimals, symbol: nvda.symbol }), collected: some({ amount: 34n * 10n ** 4n, decimals: nvda.decimals, symbol: nvda.symbol }), observedAtMs: now }),
    capabilities: { deposit: closed ? { status: "unavailable", reason: "The portfolio is closed." } : { status: "available" }, redeemInKind: { status: "available" },
      redeemUsdc: partial ? { status: "unavailable", reason: "No USDC route for AAPLc right now." } : { status: "available" } },
    observedAtMs: now,
  };
}

export function createFixturePort(hooks: Hooks, stocks: Stock[], scenario: () => FixtureScenario): CombinedPort {
  const useScenario = () => {
    const [current, setCurrent] = hooks.useState(scenario);
    hooks.useEffect(() => {
      const update = () => setCurrent(scenario());
      window.addEventListener("combined:scenario", update);
      return () => window.removeEventListener("combined:scenario", update);
    }, []);
    return current;
  };
  return {
    useLaunch(draft: CombinedDraft): CombinedLaunchModel {
      const current = useScenario();
      const [eligibility, setEligibility] = hooks.useState<Record<string, StockEligibility>>({});
      const [checks, setChecks] = hooks.useState(0);
      const [flow, setFlow] = hooks.useState<{ step: ReviewFlow; inputs: string }>({ step: { step: "ready" }, inputs: "" });
      const selection = draft.stocks.map(stock => stock.address.toLowerCase()).join(",");
      hooks.useEffect(() => {
        const timer = setTimeout(() => setEligibility(Object.fromEntries(draft.stocks.map(stock => {
          const symbol = stocks.find(item => item.address.toLowerCase() === stock.address.toLowerCase())?.symbol ?? "";
          const result: StockEligibility = current.unavailable.includes(symbol) ? { status: "unavailable", reason: `${symbol} cannot be transferred to the portfolio vault from this region.`, retryable: false }
            : current.retryable.includes(symbol) ? { status: "unavailable", reason: "RPC timeout", retryable: true }
            : { status: "supported", canQuote: !current.nonQuote.includes(symbol) };
          return [stock.address.toLowerCase(), result];
        }))), current.checkingMs);
        return () => clearTimeout(timer);
      }, [selection, checks, current]);
      if (current.policy === "loading") return { status: "loading" };
      if (current.policy === "unavailable") return { status: "unavailable", reason: "The combined launch policy for this deployment could not be verified." };
      const policy = POLICY(current);
      const visible = Object.fromEntries(draft.stocks.map(stock => [stock.address.toLowerCase(), eligibility[stock.address.toLowerCase()] ?? { status: "checking" as const }]));
      const derived = derive(draft, policy, visible, stocks);
      const issues = issuesOf(draft, derived, policy);
      const inputs = JSON.stringify(draft);
      const advance = (step: ReviewFlow, after = 400) => new Promise<void>(resolve => setTimeout(() => { setFlow({ step, inputs }); resolve(); }, after));
      const quoted = draft.quote.kind === "some" && derived.quoteCandidates.some(token => draft.quote.kind === "some" && token.address.toLowerCase() === draft.quote.value.toLowerCase());
      const allSupported = draft.stocks.every(stock => visible[stock.address.toLowerCase()].status === "supported");
      let review: ReviewFlow = flow.step;
      if (current.wallet !== "connected" && !["pending", "verified"].includes(review.step)) review = { step: "wallet", need: current.wallet === "disconnected" ? "connect" : "switch-network" };
      else if ((issues.length || !quoted || !allSupported) && !["pending", "verified", "confirming", "verifying"].includes(review.step)) review = { step: "blocked", reason: "complete the basket, fee and identity steps first." };
      else if (review.step === "prepared" && flow.inputs !== inputs) review = { step: "stale", prepared: review.prepared, cause: "inputs" };
      else if (review.step === "prepared" && review.prepared.expiresAtMs <= Date.now()) review = { step: "stale", prepared: review.prepared, cause: "expired" };
      const prepared = "prepared" in review ? review.prepared : undefined;
      return {
        status: "ready", policy, derived, issues, eligibility: visible, review,
        actions: {
          refreshEligibility: () => { setEligibility({}); setChecks(n => n + 1); },
          prepare: () => { setFlow({ step: { step: "preparing" }, inputs }); void advance({ step: "prepared", prepared: prepare(draft, derived, stocks, policy, current.expireAfterMs), approval: current.approval ? "required" : "not-needed", notice: none() }); },
          approve: () => { if (!prepared) return; setFlow({ step: { step: "approving", prepared }, inputs }); void advance({ step: "prepared", prepared, approval: "not-needed", notice: some("USDC approved. Sign the launch to continue.") }); },
          submit: () => {
            if (!prepared) return;
            const hash = "0x" + "7e".repeat(32);
            setFlow({ step: { step: "signing", prepared }, inputs });
            void (async () => {
              if (current.outcome === "rejected") return advance({ step: "failed", message: "You rejected the launch signature. Your draft is unchanged.", recover: "prepare" });
              await advance({ step: "confirming", prepared, hash });
              await advance({ step: "verifying", prepared, hash });
              await advance(current.outcome === "pending" ? { step: "pending", hash, reason: "Receipt unavailable" }
                : { step: "verified", launch: { chainId: 31337, factory: FIXTURE_COMMUNITY, portfolio: FIXTURE_PORTFOLIO, community: FIXTURE_COMMUNITY, quote: prepared.quote.address, transaction: hash } });
            })();
          },
          checkStatus: () => { void advance({ step: "verified", launch: { chainId: 31337, factory: FIXTURE_COMMUNITY, portfolio: FIXTURE_PORTFOLIO, community: FIXTURE_COMMUNITY, quote: FIXTURE_COMMUNITY, transaction: "0x" + "7e".repeat(32) } }); },
        },
      };
    },
    async uploadImage() {
      return scenario().upload === "ok" ? ok({ uri: "ipfs://fixture-robot" }) : err({ code: "METADATA_UNAVAILABLE", message: "Image publishing is not configured." });
    },
    useDetail(portfolio: Address): CombinedDetailModel {
      const current = useScenario();
      if (portfolio.toLowerCase() !== FIXTURE_PORTFOLIO) return { status: "unavailable", reason: "This share is not a combined-launch portfolio." };
      return { status: "ready", detail: fixtureDetail(current, stocks), refresh() {} };
    },
    useDetailAction(portfolio: Address, intent: DetailIntent): DetailActionModel {
      const current = useScenario();
      const [flow, setFlow] = hooks.useState<{ state: DetailActionModel["state"]; inputs: string }>({ state: { step: "ready" }, inputs: "" });
      const inputs = JSON.stringify(intent);
      const detail = fixtureDetail(current, stocks);
      const amount = intent.kind === "deposit" ? decimal(intent.usdc, 6) : decimal(intent.shares, 18);
      const shares = detail.userShares.kind === "some" ? detail.userShares.value.amount : 0n;
      const reason = amount.kind === "none" || amount.value === 0n ? (intent.kind === "deposit" ? "Enter a USDC amount above zero." : "Enter the shares to redeem.")
        : intent.kind === "redeem" && amount.value > shares ? "You can redeem up to your share balance." : undefined;
      let state = flow.state;
      if (current.wallet !== "connected" && !["pending", "done"].includes(state.step)) state = { step: "wallet", need: current.wallet === "disconnected" ? "connect" : "switch-network" };
      else if (reason && ["ready", "prepared", "stale", "failed"].includes(state.step)) state = { step: "blocked", reason };
      else if (state.step === "blocked") state = { step: "ready" };
      else if (state.step === "prepared" && flow.inputs !== inputs) state = { step: "stale", prepared: state.prepared, cause: "inputs" };
      const advance = (next: DetailActionModel["state"], after = 300) => new Promise<void>(resolve => setTimeout(() => { setFlow({ state: next, inputs }); resolve(); }, after));
      const prepared = "prepared" in state ? state.prepared : undefined;
      const quote = (): PreparedDetailAction => {
        const raw = amount.kind === "some" ? amount.value : 0n;
        const receive = intent.kind === "deposit"
          ? [{ token: detail.portfolio, estimated: { amount: raw * 10n ** 12n * 98n / 100n, decimals: 18, symbol: detail.portfolio.symbol }, minimum: { amount: raw * 10n ** 12n * 97n / 100n, decimals: 18, symbol: detail.portfolio.symbol } }]
          : intent.receive === "usdc"
          ? [{ token: { address: FIXTURE_COMMUNITY, symbol: "USDC" }, estimated: USDC(raw / 10n ** 12n * 99n / 100n), minimum: USDC(raw / 10n ** 12n * 98n / 100n) }]
          : detail.holdings.map(holding => ({ token: holding.token, estimated: { ...holding.units, amount: holding.units.amount * raw / detail.outstanding.amount }, minimum: { ...holding.units, amount: holding.units.amount * raw / detail.outstanding.amount } }));
        return { pay: intent.kind === "deposit" ? USDC(raw) : { amount: raw, decimals: 18, symbol: detail.portfolio.symbol }, receive, gas: none(),
          costs: intent.kind === "redeem" && intent.receive === "in-kind" ? none() : some([{ label: "Swap fees", amount: USDC(raw > 0n ? 120_000n : 0n) }]), expiresAtMs: Date.now() + 120_000 };
      };
      return {
        state,
        actions: {
          prepare: () => { setFlow({ state: { step: "preparing" }, inputs }); void advance({ step: "prepared", prepared: quote(), approval: intent.kind === "deposit" && current.approval ? "required" : "not-needed", notice: none() }); },
          approve: () => { if (!prepared) return; setFlow({ state: { step: "approving", prepared }, inputs }); void advance({ step: "prepared", prepared, approval: "not-needed", notice: none() }); },
          submit: () => {
            if (!prepared) return;
            const hash = "0x" + "d1".repeat(32);
            setFlow({ state: { step: "signing", prepared }, inputs });
            void (async () => { await advance({ step: "confirming", prepared, hash }); await advance({ step: "done", hash }); })();
          },
          checkStatus: () => { void advance({ step: "done", hash: "0x" + "d1".repeat(32) }); },
        },
      };
    },
    ownsPortfolio: (portfolio: Address) => portfolio.toLowerCase() === FIXTURE_PORTFOLIO,
  };
}
