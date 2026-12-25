import { none, some, type Option } from "@fusion/catalog-contracts";
import type { Address } from "../core";
import type {
  CombinedDraft,
  DraftField,
  DraftIssue,
  FlowState,
  PreparedLaunch,
  StockEligibility,
  TokenIdentity,
  VerifiedLaunch,
} from "./types";

/* Presentation rules of the combined wizard. Policy, validation and quotes come from the port;
 * these functions only decide which of those results the screens show and what the user may do next. */

export const COMBINED_STEPS = ["identity", "basket", "fee", "review"] as const;
export type CombinedStep = (typeof COMBINED_STEPS)[number];

const FIELD_STEP: Record<DraftField, CombinedStep> = {
  name: "identity",
  symbol: "identity",
  description: "identity",
  image: "identity",
  links: "identity",
  stocks: "basket",
  weights: "basket",
  quote: "basket",
  funding: "basket",
  fee: "fee",
  slippage: "review",
};

export const issueStep = (issue: DraftIssue): number => COMBINED_STEPS.indexOf(FIELD_STEP[issue.field]);
export const issuesFor = (issues: readonly DraftIssue[], ...fields: DraftField[]) =>
  issues.filter((issue) => fields.includes(issue.field));

const key = (address: Address) => address.toLowerCase();

const TOUCHES: Record<keyof CombinedDraft, readonly DraftField[]> = {
  name: ["name"],
  symbol: ["symbol"],
  description: ["description"],
  image: ["image"],
  links: ["links"],
  stocks: ["stocks", "weights"],
  quote: ["quote"],
  funding: ["funding"],
  fee: ["fee"],
  slippage: ["slippage"],
};
const DRAFT_KEYS = [
  "name",
  "symbol",
  "description",
  "image",
  "links",
  "stocks",
  "quote",
  "funding",
  "fee",
  "slippage",
] as const satisfies readonly (keyof CombinedDraft)[];
export const ALL_FIELDS: readonly DraftField[] = Object.values(TOUCHES).flat();

/** The fields a draft change touches. A field's issues are shown only once it has been touched, so a new
 * form does not open full of errors; a restored draft shows every issue. Step gating always uses all issues. */
export const touchedBy = (change: Partial<CombinedDraft>): DraftField[] =>
  DRAFT_KEYS.filter((name) => change[name] !== undefined).flatMap((name) => TOUCHES[name]);
export const shownIssues = (issues: readonly DraftIssue[], touched: ReadonlySet<DraftField>) =>
  issues.filter((issue) => touched.has(issue.field));

/** What the market quote control shows. A removed or ineligible choice is never silently replaced
 * while several candidates remain; the user picks again. */
export type QuoteView =
  | { kind: "empty" }
  | { kind: "checking" }
  | { kind: "none" }
  | { kind: "fixed"; token: TokenIdentity }
  | { kind: "choose"; candidates: readonly TokenIdentity[]; selected: Option<Address> };

/** While any selected stock is still being checked the candidate set is not final: a stored quote that is
 * already a candidate stays selectable, otherwise the control waits rather than settling on a partial set. */
export function quoteView(
  draft: Pick<CombinedDraft, "stocks" | "quote">,
  candidates: readonly TokenIdentity[],
  eligibility: Readonly<Record<string, StockEligibility>>,
): QuoteView {
  if (!draft.stocks.length) return { kind: "empty" };
  const stored = draft.quote;
  const chosen = stored.kind === "some" && candidates.some((token) => key(token.address) === key(stored.value));
  const pending = draft.stocks.some((stock) => (eligibility[key(stock.address)]?.status ?? "checking") === "checking");
  if (pending) return chosen ? { kind: "choose", candidates, selected: stored } : { kind: "checking" };
  if (!candidates.length) return { kind: "none" };
  if (candidates.length === 1) return { kind: "fixed", token: candidates[0] };
  return { kind: "choose", candidates, selected: chosen ? stored : none() };
}

/** The quote currently in effect, if the view has one. */
export function resolvedQuote(view: QuoteView): Option<TokenIdentity> {
  if (view.kind === "fixed") return some(view.token);
  if (view.kind !== "choose" || view.selected.kind === "none") return none();
  const selected = view.selected.value;
  const token = view.candidates.find((item) => key(item.address) === key(selected));
  return token ? some(token) : none();
}

/** Who set the stored quote: the wizard (single candidate or policy suggestion), the user, or nobody since
 * the previous quote left. Only a wizard-set quote follows a new suggestion. */
export type QuoteSource = "auto" | "user" | "invalidated";
export type QuoteUpdate = { kind: "keep" } | { kind: "set"; quote: Address } | { kind: "invalidate" };

/** How the stored quote follows the selection. A single candidate is unambiguous. With several, the policy
 * suggestion applies until the user chooses or a quote is removed; after a removal the user must choose. */
export function quoteUpdate(
  view: QuoteView,
  stored: Option<Address>,
  suggested: Option<Address>,
  source: QuoteSource,
): QuoteUpdate {
  const is = (address: Address) => stored.kind === "some" && key(stored.value) === key(address);
  if (view.kind === "fixed")
    return is(view.token.address) ? { kind: "keep" } : { kind: "set", quote: view.token.address };
  if (view.kind !== "choose") return { kind: "keep" };
  const suggestion =
    suggested.kind === "some" && view.candidates.some((token) => key(token.address) === key(suggested.value))
      ? suggested
      : none<Address>();
  if (view.selected.kind === "some")
    return source === "auto" && suggestion.kind === "some" && !is(suggestion.value)
      ? { kind: "set", quote: suggestion.value }
      : { kind: "keep" };
  if (stored.kind === "some") return { kind: "invalidate" };
  return source !== "invalidated" && suggestion.kind === "some"
    ? { kind: "set", quote: suggestion.value }
    : { kind: "keep" };
}

export type StockStatus = StockEligibility["status"];

/** Next is available only when every earlier step is clear: no issues, all stocks supported, a quote resolved. */
export function stepReady(
  step: CombinedStep,
  issues: readonly DraftIssue[],
  draft: Pick<CombinedDraft, "stocks" | "quote">,
  eligibility: Readonly<Record<string, StockEligibility>>,
  quote: QuoteView,
): boolean {
  const index = COMBINED_STEPS.indexOf(step);
  if (issues.some((issue) => issueStep(issue) === index)) return false;
  if (step !== "basket") return true;
  const supported = draft.stocks.every((stock) => eligibility[key(stock.address)]?.status === "supported");
  const resolved = quote.kind === "fixed" || (quote.kind === "choose" && quote.selected.kind === "some");
  return draft.stocks.length > 0 && supported && resolved;
}

export function canEnter(target: number, ready: (step: CombinedStep) => boolean): boolean {
  return COMBINED_STEPS.slice(0, target).every((step) => ready(step));
}

export type ReviewFlow = FlowState<PreparedLaunch> | { step: "verified"; launch: VerifiedLaunch };
export type CtaAction = "connect" | "switch" | "prepare" | "approve" | "submit" | "check-status" | "open" | "none";
export interface ReviewCta {
  label: string;
  action: CtaAction;
  busy: boolean;
  icon: "wallet" | "rocket" | "refresh" | "check" | "open";
}

/** Labels that differ between the launch review and a portfolio action; the rest of the journal is shared. */
export interface FlowLabels {
  prepare: string;
  preparing: string;
  submit: string;
  refresh: string;
  check: string;
}
const LAUNCH_LABELS: FlowLabels = {
  prepare: "combined.cta.prepare",
  preparing: "combined.cta.preparing",
  submit: "combined.cta.launch",
  refresh: "combined.cta.refresh",
  check: "create.checkLaunch",
};

/** One primary action per journal state. Pending receipts only offer a status check, never a second submit. */
export function flowCta<P>(flow: FlowState<P>, labels: FlowLabels): ReviewCta {
  const idle = (label: string, action: CtaAction, icon: ReviewCta["icon"]): ReviewCta => ({
    label,
    action,
    busy: false,
    icon,
  });
  const busy = (label: string): ReviewCta => ({ label, action: "none", busy: true, icon: "rocket" });
  switch (flow.step) {
    case "wallet":
      return flow.need === "connect"
        ? idle("wallet.connect", "connect", "wallet")
        : idle("wallet.switch", "switch", "wallet");
    case "blocked":
      return idle("combined.cta.blocked", "none", "rocket");
    case "ready":
      return idle(labels.prepare, "prepare", "refresh");
    case "preparing":
      return busy(labels.preparing);
    case "prepared":
      return flow.approval === "required"
        ? idle("combined.cta.approve", "approve", "check")
        : idle(labels.submit, "submit", "rocket");
    case "stale":
      return idle(labels.refresh, "prepare", "refresh");
    case "approving":
      return busy("combined.cta.approving");
    case "signing":
      return busy("combined.cta.signing");
    case "confirming":
      return busy("combined.cta.confirming");
    case "verifying":
      return busy("combined.cta.verifying");
    case "pending":
      return idle(labels.check, "check-status", "refresh");
    case "failed":
      return flow.recover === "check-status"
        ? idle(labels.check, "check-status", "refresh")
        : idle(labels.prepare, "prepare", "refresh");
  }
}

export const reviewCta = (flow: ReviewFlow): ReviewCta =>
  flow.step === "verified"
    ? { label: "combined.cta.open", action: "open", busy: false, icon: "open" }
    : flowCta(flow, LAUNCH_LABELS);

/** The prepared launch a review screen may display: current, or kept for context while stale or in flight. */
export function reviewedLaunch(flow: ReviewFlow): Option<PreparedLaunch> {
  return "prepared" in flow ? some(flow.prepared) : none();
}
