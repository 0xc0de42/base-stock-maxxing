"use client";
import { LaunchBasketStep } from "./LaunchBasketStep";
import { useState } from "react";
import { ImagePlus, Rocket, Sparkles, Wallet } from "lucide-react";
import { Alert } from "@/src/ui";
import { none, some } from "@fusion/catalog-contracts";
import { useAssetData } from "../assets/useAssetData";
import { assetPickerQuery } from "../assets/views";
import { assetDeployment } from "../assetTable/deployment";
import { pickerDefaultSort, type AssetSort } from "../assetTable/sorts";
import { SEARCH_DELAY_MS, useDebouncedValue } from "../assetTable/useDebouncedValue";
import { type PickerScope } from "../catalog/selection";
import { low, pctToBps, ZERO_ADDRESS } from "../core";
import { CombinedCreateView } from "../combined/CombinedCreateView";
import { OriginalIndexLaunchReview } from "../index/OriginalIndexLaunchReview";
import { VaultFeeStep } from "../index/VaultFeeStep";
import type { Ctx } from "../shell/context";
import { SectionBoundary } from "../shell/SectionBoundary";
import { BrandTile } from "../ui/BrandTile";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { Panel } from "../ui/Panel";
import { SplitBar } from "../ui/SplitBar";
import { ACCENT_TEXT, R_PANEL, SHADES } from "../ui/tokens";
import { bpsText } from "./bps";
import { LAUNCH_STEP_CSS, LaunchFooter, LaunchStepBar, MEGA_BUTTON, stepDirection } from "./LaunchFrame";
import { LAUNCH_STEPS, type LaunchSection } from "./launchSections";
import { Section } from "./Section";
import { VAULT_LAUNCH_STEP_KEYS } from "./VaultLaunchParts";

import { useCreateFlow, type PickerControls } from "./useCreateFlow";
import { LaunchIdentityStep } from "./LaunchIdentityStep";
export function CreateView({ ctx, onBack }: { ctx: Ctx; onBack: () => void }) {
  const launch = ctx.launch;
  switch (launch.kind) {
    case "combined":
      return <CombinedCreateView ctx={ctx} port={launch.port} onBack={onBack} />;
    case "deposit":
      return <DepositCreateView ctx={ctx} onBack={onBack} />;
  }
}

/** Picker rows come from the unified load API. Selected is local state; it keeps the last server query
 * alive, so returning to a source scope resumes the same snapshot page. */
function DepositCreateView({ ctx, onBack }: { ctx: Ctx; onBack: () => void }) {
  const deployment = assetDeployment(ctx);
  const [query, setQuery] = useState("");
  const [selectedQuery, setSelectedQuery] = useState("");
  const [pickScope, setPickScope] = useState<PickerScope>("all");
  const [dataScope, setDataScope] = useState<Exclude<PickerScope, "selected">>("all");
  const [sort, setSort] = useState<AssetSort>(() => pickerDefaultSort("all"));
  const search = useDebouncedValue(query.trim(), query.trim() ? SEARCH_DELAY_MS : 0);
  // Sources and order come from the picker destination; Trending is Clanker's provider ranking.
  const assetQuery = assetPickerQuery(deployment, dataScope, search, sort);
  const data = useAssetData(assetQuery.kind === "ok" ? some(assetQuery.value) : none());
  const lookup = assetPickerQuery(deployment, "all");
  const choose = (scope: PickerScope) => {
    // A tab switch restores that tab's default order; Selected follows the draft.
    if (scope !== pickScope && scope !== "selected") setSort(pickerDefaultSort(scope));
    setPickScope(scope);
    if (scope !== "selected") setDataScope(scope);
  };
  return (
    <CreateFlow
      ctx={ctx}
      onBack={onBack}
      pickScope={pickScope}
      setPickScope={choose}
      query={pickScope === "selected" ? selectedQuery : query}
      setQuery={pickScope === "selected" ? setSelectedQuery : setQuery}
      picker={{
        data,
        queryKey: JSON.stringify(assetQuery.kind === "ok" ? assetQuery.value : dataScope),
        lookupQuery: lookup.kind === "ok" ? some(lookup.value) : none(),
        sort,
        setSort,
      }}
    />
  );
}

function CreateFlow({ ctx, onBack, ...controls }: { ctx: Ctx; onBack: () => void } & PickerControls) {
  const flow = useCreateFlow(ctx, controls.picker, controls.setPickScope);
  const {
    created,
    ui,
    ticker,
    setCreated,
    startOver,
    wallet,
    form,
    snap,
    feeVault,
    total,
    setTotal,
    set,
    dir,
    formRef,
    stage,
    goStage,
    stepBlocked,
    pickValues,
    executionVersion,
    editBasket,
    setLiveLaunch,
    onConfirmed,
    draftState,
    ready,
    connectWallet,
    liveLaunch,
    basketRoutesReady,
  } = flow;
  if (created) {
    return (
      <Panel className="flex flex-col items-start gap-3" role="status">
        <Sparkles aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-xl font-black">{ui.t("create.doneTitle", { ticker })}</h2>
        <p className="text-sm leading-6 text-muted">Confirmed portfolio token {created}</p>
        <div className="flex flex-wrap gap-2">
          {created !== ZERO_ADDRESS ? (
            <Button data-fusion-btn="primary" onClick={() => ctx.open(created)}>
              {ui.t("create.openIndex")}
            </Button>
          ) : null}
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => {
              setCreated(null);
              startOver();
            }}
          >
            {ui.t("create.another")}
          </Button>
        </div>
      </Panel>
    );
  }

  const connectLabel = !wallet.isConnected ? ui.t("wallet.connect") : ui.t("wallet.switch");
  const vaultSteps = VAULT_LAUNCH_STEP_KEYS.map((key) => ui.t(key));
  const stepNames: string[] = feeVault
    ? vaultSteps
    : LAUNCH_STEPS.map((key, i) => ui.t(i === 2 ? "launch.step.budget" : `launch.step.${key}`));
  const launchBudget = (
    <div id="launch-size" className="space-y-3">
      <div className="space-y-3">
        <Field
          id="fusion-create-budget"
          label="Initial backing budget"
          suffix="USDC"
          hint="The maximum USDC you authorize for the basket purchase, including slippage. Unspent USDC returns to your wallet."
          value={total}
          onChange={setTotal}
        />
        <Field
          id="fusion-create-slippage"
          label="Slippage"
          suffix="%"
          value={form.slippage}
          onChange={(slippage) => set({ slippage })}
        />
      </div>
      <p className="text-xs leading-5 text-muted">
        You receive all initial portfolio shares. Their amount is calculated from the completed purchase. New deposits
        mint proportional shares and redemptions burn them.
      </p>
    </div>
  );

  return (
    <div
      ref={formRef}
      data-fusion-wizard={feeVault ? "v5" : undefined}
      className={cx(R_PANEL, "min-w-0 overflow-hidden border border-white/[0.08] bg-panel")}
    >
      <style>{LAUNCH_STEP_CSS}</style>
      <Section first>
        <div className="flex items-center gap-2.5">
          <BrandTile />
          <h2 className="min-w-0 text-[20px] font-black leading-tight sm:text-2xl">{ui.t("create.title")}</h2>
        </div>
        <LaunchStepBar
          ui={ui}
          steps={stepNames}
          stage={stage}
          onStep={goStage}
          disabled={stepBlocked}
          flagged={() => false}
        />
      </Section>

      <div key={`step-${stage}`} data-fusion-step={stepDirection(dir)}>
        {/* The step bar already shows this title. */}
        <h3 className="sr-only">{stepNames[stage]}</h3>
        {stage === 0 ? <LaunchIdentityStep flow={flow} /> : null}

        {stage === 1 ? (
          <LaunchBasketStep flow={flow} controls={controls} title={feeVault ? vaultSteps[1] : undefined} />
        ) : null}

        {stage === 2 ? (
          <Section>
            {feeVault ? (
              <div id="launch-fees" className="space-y-3">
                <VaultFeeStep ui={ui} form={form} executionVersion={executionVersion} onChange={set} />
              </div>
            ) : (
              launchBudget
            )}
          </Section>
        ) : null}

        {stage === 3 ? (
          <Section className="space-y-4">
            <div id="launch-summary" className="space-y-4">
              {/* The fee-vault review summary owns the artwork, name, basket and bar. */}
              {feeVault ? null : (
                <>
                  <div className="flex items-center gap-3">
                    {form.imagePreview ? (
                      <img
                        src={form.imagePreview}
                        alt=""
                        className="h-14 w-14 shrink-0 border border-white/15 object-cover"
                      />
                    ) : (
                      <span className="grid h-14 w-14 shrink-0 place-items-center border-2 border-dashed border-white/20 text-dim">
                        <ImagePlus aria-hidden="true" className="h-5 w-5" />
                      </span>
                    )}
                    <div className="min-w-0">
                      <p className="font-mono text-micro font-bold uppercase tracking-wider text-dim">
                        {ui.t("launch.sum.title")}
                      </p>
                      <p className="mt-1 break-words text-xl font-black leading-tight">
                        {form.name.trim() || ui.t("launch.unnamed")}{" "}
                        <span className="font-mono text-sm text-muted">{form.symbol.trim() || "—"}</span>
                      </p>
                    </div>
                  </div>
                  <button type="button" onClick={editBasket} className="block w-full text-left">
                    <SplitBar
                      parts={[
                        ...form.picks.map((item, i) => ({
                          bps: pctToBps(item.weight),
                          className: SHADES[i % SHADES.length],
                        })),
                        {
                          bps: Math.max(0, 10_000 - pickValues.reduce((s, v) => s + v, 0)),
                          className: "bg-white/10",
                        },
                      ]}
                    />
                    <span className="mt-1.5 block truncate text-xs text-muted">
                      {form.picks.length
                        ? form.picks
                            .slice(0, 4)
                            .map(
                              (item) =>
                                `${snap.assets[low(item.asset)]?.symbol ?? "?"} ${bpsText(pctToBps(item.weight))}`,
                            )
                            .join(" · ") + (form.picks.length > 4 ? ` · +${form.picks.length - 4}` : "")
                        : ui.t("launch.weights.empty")}
                    </span>
                  </button>
                </>
              )}
              <SectionBoundary t={ui.t} section="launch-review">
                {ctx.indexSigner && ctx.indexSession ? (
                  <OriginalIndexLaunchReview
                    ui={ui}
                    onEditBasket={editBasket}
                    client={ctx.indexClient}
                    clankerTokens={flow.clankerTokens}
                    form={form}
                    total={total}
                    account={wallet.address}
                    wrongNetwork={wallet.isWrongNetwork}
                    assetSymbols={Object.fromEntries(
                      Object.entries(snap.assets).map(([address, asset]) => [address.toLowerCase(), asset.symbol]),
                    )}
                    signer={ctx.indexSigner}
                    session={ctx.indexSession}
                    onAction={setLiveLaunch}
                    addLocalNetwork={wallet.addLocalNetwork}
                    localWalletRpc={wallet.localWalletRpc}
                    onConfirmed={onConfirmed}
                  />
                ) : (
                  <Alert tone="warning">Live launch review is unavailable.</Alert>
                )}
              </SectionBoundary>
            </div>
          </Section>
        ) : null}
      </div>

      <LaunchFooter
        ui={ui}
        steps={stepNames}
        stage={stage}
        onBack={onBack}
        onStep={goStage}
        nextDisabled={stepBlocked(stage + 1)}
        draftSession={draftState === "session"}
        onStartOver={() => {
          startOver();
          goStage(0);
        }}
        finalAction={
          <>
            {stage === LAUNCH_STEPS.length - 1 && !ready ? (
              <button
                type="button"
                data-fusion-mega=""
                aria-label={connectLabel}
                onClick={connectWallet}
                className={MEGA_BUTTON}
              >
                <Wallet aria-hidden="true" className="h-5 w-5" />
                {connectLabel}
              </button>
            ) : null}
            {ready && liveLaunch && stage === LAUNCH_STEPS.length - 1 ? (
              <button
                type="button"
                data-fusion-mega=""
                onClick={liveLaunch.run}
                disabled={liveLaunch.disabled || (!liveLaunch.statusOnly && !basketRoutesReady)}
                aria-busy={liveLaunch.busy || undefined}
                className={cx(MEGA_BUTTON, "disabled:cursor-not-allowed disabled:opacity-50")}
              >
                <Rocket aria-hidden="true" className="h-5 w-5" />
                {liveLaunch.statusOnly
                  ? ui.t(liveLaunch.busy ? "create.checkingLaunch" : "create.checkLaunch")
                  : liveLaunch.busy
                    ? "Launching…"
                    : "Launch portfolio"}
              </button>
            ) : null}
          </>
        }
      />
    </div>
  );
}
