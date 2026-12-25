"use client";
import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink, RefreshCw, Rocket, Wallet } from "lucide-react";
import { none, some } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import type { AssetDeploymentScope } from "../assets/views";
import { assetDeployment } from "../assetTable/deployment";
import { type Address, type AssetInfo, low } from "../core";
import { LAUNCH_STEP_CSS, LaunchFooter, LaunchStepBar, MEGA_BUTTON, stepAnimation } from "../create/LaunchFrame";
import { Section } from "../create/Section";
import { pickerMetadata } from "../create/picker";
import type { Ctx } from "../shell/context";
import { readFusionStorage } from "../shell/storage";
import { BrandTile } from "../ui/BrandTile";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { R_PANEL } from "../ui/tokens";
import { BasketStep, useStockPicker } from "./BasketStep";
import {
  combinedDraftKey,
  emptyCombinedDraft,
  restoreCombinedDraft,
  serializeCombinedDraft,
  type StockLabel,
} from "./draft";
import { FeeStep } from "./FeeStep";
import { IdentityStep } from "./IdentityStep";
import { ReviewStep } from "./ReviewStep";
import type { CombinedDraft, CombinedPort, DraftField } from "./types";
import {
  ALL_FIELDS,
  canEnter,
  COMBINED_STEPS,
  issueStep,
  shownIssues,
  touchedBy,
  quoteUpdate,
  quoteView,
  resolvedQuote,
  reviewCta,
  stepReady,
  type CombinedStep,
  type QuoteSource,
  type ReviewFlow,
} from "./view";

/** Launch wizard for the combined (Plan B) model: Identity → Basket → Fee → Review in the existing frame. */
export function CombinedCreateView({ ctx, port, onBack }: { ctx: Ctx; port: CombinedPort; onBack: () => void }) {
  const deployment = assetDeployment(ctx);
  if (deployment.kind === "none")
    return (
      <StateNotice
        tone="warning"
        title={ctx.ui.t("combined.unavailable.title")}
        body={ctx.ui.t("combined.unavailable.data")}
      />
    );
  return <CombinedFlow ctx={ctx} port={port} deployment={deployment.value} onBack={onBack} />;
}

function saveDraft(key: string, draft: CombinedDraft, labels: Record<string, StockLabel>): boolean {
  for (const keepPreview of [true, false]) {
    try {
      window.localStorage.setItem(key, serializeCombinedDraft(draft, labels, { keepPreview }));
      return true;
    } catch {
      /* A large image preview can exceed the quota; retry without it, then keep the session copy. */
    }
  }
  return false;
}

const IN_FLIGHT = new Set<ReviewFlow["step"]>(["signing", "confirming", "verifying"]);
const ICONS = { wallet: Wallet, rocket: Rocket, refresh: RefreshCw, check: Check, open: ExternalLink };

function CombinedFlow({
  ctx,
  port,
  deployment,
  onBack,
}: {
  ctx: Ctx;
  port: CombinedPort;
  deployment: AssetDeploymentScope;
  onBack: () => void;
}) {
  const { ui } = ctx;
  const draftKey = combinedDraftKey(ctx.snap.scope);
  const [initial] = useState(() => restoreCombinedDraft(readFusionStorage(draftKey)));
  const [draft, setDraft] = useState(initial.draft);
  const [labels, setLabels] = useState(initial.labels);
  const [draftSession, setDraftSession] = useState(false);
  const [stage, setStage] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const [quoteSource, setQuoteSource] = useState<QuoteSource>(initial.draft.quote.kind === "some" ? "user" : "auto");
  const formRef = useRef<HTMLDivElement | null>(null);
  const picker = useStockPicker(deployment);
  const model = port.useLaunch(draft);
  const ready = model.status === "ready" ? model : undefined;
  const [touched, setTouched] = useState<ReadonlySet<DraftField>>(
    () => new Set(initial.restored === "restored" ? ALL_FIELDS : []),
  );
  const patch = (next: Partial<CombinedDraft>) => {
    setDraft((previous) => ({ ...previous, ...next }));
    setTouched((previous) => new Set([...previous, ...touchedBy(next)]));
  };

  useEffect(() => {
    setDraftSession(!saveDraft(draftKey, draft, labels));
  }, [draftKey, draft, labels]);

  const quote = ready
    ? quoteView(draft, ready.derived.quoteCandidates, ready.eligibility)
    : ({ kind: "checking" } as const);
  const suggested = ready ? ready.derived.suggestedQuote : none<Address>();
  // The port returns fresh objects each render, so the effect follows their serialized values.
  const quoteKey = JSON.stringify([quote, draft.quote, suggested, quoteSource]);
  useEffect(() => {
    if (!ready) return;
    const update = quoteUpdate(quote, draft.quote, suggested, quoteSource);
    if (update.kind === "set") {
      setQuoteSource("auto");
      patch({ quote: some(update.quote) });
    } else if (update.kind === "invalidate") {
      setQuoteSource("invalidated");
      patch({ quote: none() });
    }
  }, [quoteKey]);

  // A launch verified during this visit opens its portfolio. A recovered one waits for the user's click.
  // Runs after every render to compare the journal step with the previous one.
  const previousStep = useRef(ready?.review.step);
  useEffect(() => {
    const step = ready?.review.step;
    if (step === "verified" && previousStep.current && IN_FLIGHT.has(previousStep.current)) openLaunch();
    previousStep.current = step;
  });

  const openLaunch = () => {
    if (ready?.review.step !== "verified") return;
    const { launch } = ready.review;
    try {
      window.localStorage.removeItem(draftKey);
    } catch {
      /* Storage is optional. */
    }
    ctx.open(launch.portfolio, { chainId: launch.chainId, address: launch.portfolio });
    void ctx.refresh().catch((error) => logger.warn("launch.refresh.deferred", { error }));
  };

  const toggle = (asset: AssetInfo) => {
    const key = low(asset.address);
    const has = draft.stocks.some((stock) => low(stock.address) === key);
    if (!has && ready && draft.stocks.length >= ready.policy.stockCount.max) return;
    setLabels((previous) => {
      const next = { ...previous };
      if (has) delete next[key];
      else {
        const meta = pickerMetadata(asset);
        next[key] = {
          address: asset.address,
          symbol: meta.symbol,
          name: meta.name ?? "",
          ...(meta.logoURI ? { logoURI: meta.logoURI } : {}),
        };
      }
      return next;
    });
    patch({
      stocks: has
        ? draft.stocks.filter((stock) => low(stock.address) !== key)
        : [...draft.stocks, { address: asset.address, weightBps: 0 }],
    });
  };

  const steps = COMBINED_STEPS.map((step) => ui.t(`combined.step.${step}`));
  const stepOk = (step: CombinedStep) => !!ready && stepReady(step, ready.issues, draft, ready.eligibility, quote);
  const goStage = (n: number) => {
    if (n === stage || (n > stage && !canEnter(n, stepOk))) return;
    setDir(n > stage ? 1 : -1);
    setStage(n);
    const el = formRef.current;
    if (el && el.getBoundingClientRect().top < 0)
      window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 12, behavior: "smooth" });
  };
  const startOver = () => {
    setDraft(emptyCombinedDraft());
    setLabels({});
    setTouched(new Set());
    setQuoteSource("auto");
    goStage(0);
  };

  const effectiveQuote = resolvedQuote(quote);
  const symbols = {
    community: draft.symbol.trim() || "—",
    portfolio: ready?.derived.portfolioSymbol.kind === "ok" ? ready.derived.portfolioSymbol.value : "—",
    quote: effectiveQuote.kind === "some" ? effectiveQuote.value.symbol : "—",
  };

  const cta = ready ? reviewCta(ready.review) : undefined;
  const Icon = cta ? ICONS[cta.icon] : Rocket;
  const runCta = () => {
    if (!ready || !cta) return;
    switch (cta.action) {
      case "connect":
        return ctx.connect();
      case "switch":
        return ctx.switchNetwork();
      case "prepare":
        return ready.actions.prepare();
      case "approve":
        return ready.actions.approve();
      case "submit":
        return ready.actions.submit();
      case "check-status":
        return ready.actions.checkStatus();
      case "open":
        return openLaunch();
      case "none":
        return;
    }
  };
  const finalAction = cta ? (
    <button
      type="button"
      data-fusion-mega=""
      onClick={runCta}
      disabled={cta.busy || cta.action === "none"}
      aria-busy={cta.busy || undefined}
      className={cx(MEGA_BUTTON, "disabled:cursor-not-allowed disabled:opacity-50")}
    >
      <Icon aria-hidden="true" className={cx("h-5 w-5", cta.busy && "animate-spin")} />
      {ui.t(cta.label)}
    </button>
  ) : null;

  const policy = ready ? some(ready.policy) : none();
  const issues = ready ? shownIssues(ready.issues, touched) : [];
  return (
    <div ref={formRef} className={cx(R_PANEL, "min-w-0 overflow-hidden border border-white/[0.08] bg-[#0A0C0B]")}>
      <style>{LAUNCH_STEP_CSS}</style>
      <Section first>
        <div className="flex items-center gap-2.5">
          <BrandTile />
          <h2 className="text-2xl font-black leading-tight">{ui.t("create.title")}</h2>
        </div>
        <LaunchStepBar
          ui={ui}
          steps={steps}
          stage={stage}
          onStep={goStage}
          disabled={(n) => n > stage && !canEnter(n, stepOk)}
          flagged={(n) => issues.some((issue) => issueStep(issue) === n)}
        />
      </Section>
      <div key={`step-${stage}`} data-fusion-step="" style={stepAnimation(dir)}>
        {stage === 0 ? (
          <Section className="space-y-5">
            {model.status === "unavailable" ? (
              <StateNotice tone="warning" title={ui.t("combined.unavailable.title")} body={model.reason} />
            ) : model.status === "loading" ? (
              <p role="status" className="text-sm text-[#9BA19A]">
                {ui.t("combined.loading")}
              </p>
            ) : null}
            <IdentityStep
              ui={ui}
              draft={draft}
              patch={patch}
              policy={policy}
              portfolioSymbol={ready ? some(ready.derived.portfolioSymbol) : none()}
              issues={issues}
              upload={(file) => port.uploadImage(file)}
            />
          </Section>
        ) : !ready ? (
          <Section>
            {model.status === "unavailable" ? (
              <StateNotice tone="warning" title={ui.t("combined.unavailable.title")} body={model.reason} />
            ) : (
              <p role="status" className="text-sm text-[#9BA19A]">
                {ui.t("combined.loading")}
              </p>
            )}
          </Section>
        ) : stage === 1 ? (
          <Section>
            <BasketStep
              ui={ui}
              picker={picker}
              draft={draft}
              patch={patch}
              labels={labels}
              onToggle={toggle}
              policy={ready.policy}
              derived={ready.derived}
              eligibility={ready.eligibility}
              issues={issues}
              quote={quote}
              quoteInvalidated={quoteSource === "invalidated"}
              onQuote={(address) => {
                setQuoteSource("user");
                patch({ quote: some(address) });
              }}
              refreshEligibility={ready.actions.refreshEligibility}
            />
          </Section>
        ) : stage === 2 ? (
          <Section>
            <FeeStep
              ui={ui}
              draft={draft}
              patch={patch}
              policy={ready.policy}
              derived={ready.derived}
              issues={issues}
              symbols={symbols}
            />
          </Section>
        ) : (
          <Section>
            <ReviewStep
              ui={ui}
              draft={draft}
              patch={patch}
              policy={ready.policy}
              derived={ready.derived}
              issues={issues}
              flow={ready.review}
              symbols={symbols}
            />
          </Section>
        )}
      </div>
      <LaunchFooter
        ui={ui}
        steps={steps}
        stage={stage}
        onBack={onBack}
        onStep={goStage}
        nextDisabled={!canEnter(stage + 1, stepOk)}
        draftSession={draftSession}
        onStartOver={startOver}
        finalAction={finalAction}
      />
    </div>
  );
}
