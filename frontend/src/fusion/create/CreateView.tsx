"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ImagePlus, Rocket, Sparkles, Wallet } from "lucide-react";
import { Alert } from "@/src/ui";
import { none, some, type Option as Maybe } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { useAssetData } from "../assets/useAssetData";
import { assetCandidateRegistry, assetPickerQuery, type AssetViewQuery } from "../assets/views";
import { assetDeployment } from "../assetTable/deployment";
import { pickerDefaultSort, type AssetSort } from "../assetTable/sorts";
import { SEARCH_DELAY_MS, useDebouncedValue } from "../assetTable/useDebouncedValue";
import { type PickerScope } from "../catalog/selection";
import {
  type Address,
  type AssetInfo,
  type CreateForm,
  defaultForm,
  isUsd,
  low,
  MAX_ASSETS,
  pctToBps,
  same,
  ZERO_ADDRESS,
} from "../core";
import { CombinedCreateView } from "../combined/CombinedCreateView";
import { OriginalIndexLaunchReview, type LaunchAction } from "../index/OriginalIndexLaunchReview";
import { useIndexBasketEligibility } from "../index/useIndexBasketEligibility";
import { isFeeVault, VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE, vaultFeeInput } from "../index/vaultFees";
import { VaultFeeStep } from "../index/VaultFeeStep";
import type { LaunchEvidence } from "../live/launchReceipt";
import type { Ctx } from "../shell/context";
import { assetName } from "../shell/labels";
import { SectionBoundary } from "../shell/SectionBoundary";
import { removeSaved } from "../shell/storage";
import { BrandTile } from "../ui/BrandTile";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { Panel } from "../ui/Panel";
import { SecNo } from "../ui/SectionTitle";
import { SplitBar } from "../ui/SplitBar";
import { ACCENT_TEXT, R_CTRL, R_PANEL, SHADES } from "../ui/tokens";
import { AssetPicker } from "./AssetPicker";
import { bpsText } from "./bps";
import { FillSplit } from "./FillSplit";
import {
  LAUNCH_STEP_CSS,
  LaunchFooter,
  LaunchImageField,
  LaunchLinkFields,
  LaunchStepBar,
  MEGA_BUTTON,
} from "./LaunchFrame";
import { LAUNCH_DRAFT, type LaunchDraft, persistLaunchDraft, readLaunchDraft } from "./launchDraft";
import { readImagePreview, startImagePick } from "./launchImage";
import { openVerifiedLaunch } from "./openVerifiedLaunch";
import { LAUNCH_STEPS, type LaunchSection, scrollToSection, STAGE_OF } from "./launchSections";
import { pickerMetadata } from "./picker";
import { NestedFusionDisclosure } from "./NestedFusionDisclosure";
import { Section } from "./Section";
import { suggestTicker } from "./suggestTicker";
import { OptionalFields, VAULT_LAUNCH_STEP_KEYS } from "./VaultLaunchParts";

/** Picker candidates, their order and the query that resolves a saved selection. */
interface PickerData {
  data: AssetDataValue;
  queryKey: string;
  lookupQuery: Maybe<AssetViewQuery>;
  sort: AssetSort;
  setSort: (sort: AssetSort) => void;
}

/** What an index launch asks for when nothing was saved. */
const DEFAULT_TOTAL = "850";

interface PickerControls {
  pickScope: PickerScope;
  setPickScope: (scope: PickerScope) => void;
  query: string;
  setQuery: (query: string) => void;
  picker: PickerData;
}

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

function CreateFlow({
  ctx,
  onBack,
  pickScope,
  setPickScope,
  query,
  setQuery,
  picker,
}: { ctx: Ctx; onBack: () => void } & PickerControls) {
  // Version 5 and 6 vaults add USDC entry and exit fees to the deposit launch.
  const feeVault = isFeeVault(ctx.indexClient);
  const executionVersion = ctx.indexClient.manifest.executionVersion;
  const live = ctx.snap.live;
  const { ui, wallet } = ctx;
  // Drafts are kept per version, so a version 5 preview selection never becomes a binding version 6 allocation.
  const draftKey = `${ctx.snap.scope ? `${LAUNCH_DRAFT}:${ctx.snap.scope}` : LAUNCH_DRAFT}${feeVault ? `:vault-v${executionVersion}` : ":deposit"}`;
  const [saved] = useState(() => readLaunchDraft(draftKey));
  const [selectedMetadata, setSelectedMetadata] = useState<Record<string, AssetInfo>>(() =>
    Object.fromEntries(Object.entries(saved?.selectedAssets ?? {}).map(([key, asset]) => [key, pickerMetadata(asset)])),
  );
  const { pages } = picker.data;
  // Delivered rows supply identity for selection; saved selections keep their metadata across page eviction and
  // refresh. Observations are rendered from rows, never from this map.
  const snap = useMemo(() => {
    const assets = assetCandidateRegistry(
      pages.flatMap((page) => page.rows),
      selectedMetadata,
    );
    return {
      ...ctx.snap,
      assets,
      factory: { ...ctx.snap.factory, candidates: Object.values(assets).map((asset) => asset.address) },
    };
  }, [ctx.snap, selectedMetadata, pages]);
  // The fee-vault first purchase is fixed; drafts and imports cannot change its spend cap or slippage.
  const vaultFixedFields = feeVault ? { slippage: VAULT_FIRST_PURCHASE.slippagePercent } : undefined;
  const startingForm = () => ({ ...defaultForm(snap), ...(feeVault && VAULT_FEE_DEFAULTS), ...vaultFixedFields });
  const [form, setForm] = useState<CreateForm>(() => ({
    ...startingForm(),
    ...saved?.form,
    ...vaultFixedFields,
  }));
  const feesReady = !feeVault || vaultFeeInput(form, executionVersion).kind === "ok";
  const [enteredTotal, setTotal] = useState(saved?.total ?? DEFAULT_TOTAL);
  const total = feeVault ? VAULT_FIRST_PURCHASE.budgetUsdc : enteredTotal;
  const [eligibilityRefresh, setEligibilityRefresh] = useState(0);
  const basketEligibility = useIndexBasketEligibility(
    ctx.indexClient,
    live?.block,
    form.picks.map((item) => item.asset),
    eligibilityRefresh,
  );
  const basketRoutesReady =
    form.picks.length > 0 && form.picks.every((item) => basketEligibility[low(item.asset)]?.status === "available");
  const [symbolEdited, setSymbolEdited] = useState(saved?.symbolEdited ?? false);
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [stage, setStage] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const formRef = useRef<HTMLDivElement | null>(null);
  const [image, setImage] = useState<{
    status: "idle" | "uploading" | "done" | "error";
    error?: string;
  }>(() => ({ status: saved?.form?.image ? "done" : "idle" }));
  const [created, setCreated] = useState<Address | null>(null);
  const set = (patch: Partial<CreateForm>) => setForm((prev) => ({ ...prev, ...patch }));

  const [draftState, setDraftState] = useState<"saved" | "session">("saved");
  const saveDraft = () => {
    // Drafts keep identity metadata; observations are read again rather than restored as current.
    const selectedAssets = Object.fromEntries(
      form.picks
        .map(({ asset }) => low(asset))
        .filter((key) => snap.assets[key])
        .map((key) => [key, pickerMetadata(snap.assets[key])]),
    );
    const draft: LaunchDraft = { form, total, symbolEdited, selectedAssets };
    return persistLaunchDraft(draftKey, draft);
  };
  // Drafts autosave silently on every change.
  useEffect(() => {
    if (!created) setDraftState(saveDraft());
  }, [created, form, total, symbolEdited, snap.assets]); // eslint-disable-line react-hooks/exhaustive-deps
  const imageFailed = () => setImage({ status: "error", error: "launch.image.failed" });
  // The launch review stores the image with the portfolio's identity.
  const pickImage = async (file: File) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      setImage({ status: "error", error: "launch.image.badType" });
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      setImage({ status: "error", error: "launch.image.tooBig" });
      return;
    }
    const preview = await readImagePreview(file);
    if (preview.kind === "error") return imageFailed();
    set({ imagePreview: preview.value, image: "" });
    setImage({ status: "done" });
  };

  const ticker = form.symbol.trim().toUpperCase();
  const pickValues = form.picks.map((item) => pctToBps(item.weight));
  const setPickValues = (values: number[]) =>
    set({
      picks: form.picks.map((item, i) => ({
        ...item,
        weight: bpsText(values[i]),
      })),
    });
  const togglePick = (asset: Address) => {
    const has = form.picks.some((item) => same(item.asset, asset));
    if (!has && form.picks.length >= MAX_ASSETS) return;
    setSelectedMetadata((previous) => {
      const next = { ...previous };
      if (has) delete next[low(asset)];
      else if (snap.assets[low(asset)]) next[low(asset)] = pickerMetadata(snap.assets[low(asset)]);
      return next;
    });
    set({
      picks: has ? form.picks.filter((item) => !same(item.asset, asset)) : [...form.picks, { asset, weight: "0" }],
    });
    if (has)
      setLocked((prev) => {
        const next = new Set(prev);
        next.delete(low(asset));
        return next;
      });
  };
  const setName = (name: string) => set(symbolEdited ? { name } : { name, symbol: suggestTicker(name) });
  const selectedRows = form.picks.map((item) => snap.assets[low(item.asset)]).filter(Boolean);
  const full = form.picks.length >= MAX_ASSETS;
  const hasFusionPick = form.picks.some((item) => snap.assets[low(item.asset)]?.sources?.includes("fusion"));
  const stepBlocked = (n: number) => (n > 1 && !basketRoutesReady) || (n > 2 && !feesReady);
  const goStage = (n: number) => {
    if (n === stage) return;
    if (stepBlocked(n)) return;
    setDir(n > stage ? 1 : -1);
    setStage(n);
    const el = formRef.current;
    if (el && el.getBoundingClientRect().top < 0)
      window.scrollTo({
        top: el.getBoundingClientRect().top + window.scrollY - 12,
        behavior: "smooth",
      });
  };
  const editBasket = () => {
    if (stage === STAGE_OF.weights) return scrollToSection("weights");
    goStage(STAGE_OF.weights);
    setTimeout(() => scrollToSection("weights"), 450);
  };
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const [liveLaunch, setLiveLaunch] = useState<LaunchAction>();
  const currentHost = useRef(ctx);
  currentHost.current = ctx;
  const onConfirmed = (evidence: LaunchEvidence) => {
    if (!openVerifiedLaunch(currentHost.current, evidence)) return;
    setCreated(evidence.share);
    removeSaved(draftKey);
  };
  const connectWallet = () => (wallet.isConnected ? ctx.switchNetwork() : ctx.connect());
  const startOver = () => {
    setForm(startingForm());
    setImage({ status: "idle" });
    setPickScope("all");
    setTotal(DEFAULT_TOTAL);
    setSymbolEdited(false);
    setLocked(new Set());
  };

  const settlementBlocked = (address: Address) => (isUsd(snap, address) ? ui.t("table.picker.settlement") : undefined);
  if (created) {
    return (
      <Panel className="flex flex-col items-start gap-3" role="status">
        <Sparkles aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-xl font-black">{ui.t("create.doneTitle", { ticker })}</h2>
        <p className="text-sm leading-6 text-[#9BA19A]">Confirmed portfolio token {created}</p>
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
  const secTitle = (n: number, key: LaunchSection, right?: ReactNode, title?: string) => (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex items-start gap-2">
        <h3 className="text-base font-bold leading-snug">
          <SecNo n={n} />
          {title ?? ui.t(`launch.sec.${key}`)}
        </h3>
      </div>
      {right}
    </div>
  );
  const pickRows = form.picks.map((item, i) => ({
    id: low(item.asset),
    label: assetName(ui, snap.assets[low(item.asset)]),
    swatch: SHADES[i % SHADES.length],
  }));

  const vaultSteps = VAULT_LAUNCH_STEP_KEYS.map((key) => ui.t(key));
  const stepNames: string[] = feeVault
    ? vaultSteps
    : LAUNCH_STEPS.map((key, i) => ui.t(i === 2 ? "launch.step.budget" : `launch.step.${key}`));
  const launchBudget = (
    <div id="launch-size" className="space-y-3">
      {secTitle(3, "size")}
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
      <p className="text-xs leading-5 text-[#9BA19A]">
        You receive all initial portfolio shares. Their amount is calculated from the completed purchase. New deposits
        mint proportional shares and redemptions burn them.
      </p>
    </div>
  );
  const stepAnim = {
    animation: `${dir > 0 ? "h-step-next" : "h-step-prev"} .42s cubic-bezier(.2,.8,.2,1) both`,
  };

  return (
    <div
      ref={formRef}
      data-fusion-wizard={feeVault ? "v5" : undefined}
      className={cx(R_PANEL, "min-w-0 overflow-hidden border border-white/[0.08] bg-[#0A0C0B]")}
    >
      <style>{LAUNCH_STEP_CSS}</style>
      <Section first>
        <div className="flex items-center gap-2.5">
          <BrandTile />
          <h2 className={cx("font-black leading-tight", feeVault ? "min-w-0 text-xl sm:text-2xl" : "text-2xl")}>
            {ui.t("create.title")}
          </h2>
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

      <div key={`step-${stage}`} data-fusion-step="" style={stepAnim}>
        {stage === 0 ? (
          <Section className="space-y-5">
            <div id="launch-identity" className="space-y-5">
              {secTitle(1, "identity")}
              <LaunchImageField
                ui={ui}
                inputId="launch-image"
                preview={form.imagePreview}
                uploading={image.status === "uploading"}
                error={image.status === "error" ? ui.t(image.error ?? "launch.image.failed") : undefined}
                done={!!form.image}
                hint={ui.t("launch.image.portfolioHint")}
                onPick={(file) => startImagePick(() => pickImage(file), imageFailed)}
                onRemove={() => {
                  set({ image: "", imagePreview: "" });
                  setImage({ status: "idle" });
                }}
              />
              <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <Field
                  id="fusion-create-name"
                  label={`${ui.t("launch.tokenName")} *`}
                  value={form.name}
                  onChange={setName}
                  inputMode="text"
                  maxLength={32}
                />
                <Field
                  id="fusion-create-symbol"
                  label={`${ui.t("launch.tokenSymbol")} *`}
                  hint={symbolEdited ? ui.t("launch.symbolRule") : ui.t("launch.symbolSuggested")}
                  value={form.symbol}
                  onChange={(symbol) => {
                    setSymbolEdited(symbol !== "");
                    set({
                      symbol: Array.from(symbol.replace(/\s/g, "")).slice(0, 10).join(""),
                    });
                  }}
                  inputMode="text"
                />
              </div>
              <div>
                <label htmlFor="fusion-create-description" className="text-xs text-[#9BA19A]">
                  {ui.t("launch.tokenDescription")}
                </label>
                <textarea
                  id="fusion-create-description"
                  rows={3}
                  maxLength={500}
                  value={form.description}
                  onChange={(event: { target: { value: string } }) => set({ description: event.target.value })}
                  className={cx(
                    "mt-1 w-full resize-y border border-white/15 bg-black/50 px-3 py-2 text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]",
                    R_CTRL,
                  )}
                />
              </div>
              {(() => {
                const links = (
                  <LaunchLinkFields
                    ui={ui}
                    values={form}
                    onChange={(key, value) => set({ [key]: value } as Partial<CreateForm>)}
                  />
                );
                return feeVault ? (
                  <OptionalFields
                    summary={ui.t("vaultLaunch.links")}
                    initiallyOpen={[
                      form.website,
                      form.twitter,
                      form.telegram,
                      form.github,
                      form.youtube,
                      form.debox,
                    ].some(Boolean)}
                  >
                    {links}
                  </OptionalFields>
                ) : (
                  <div>
                    <p className="text-xs text-[#9BA19A]">{ui.t("launch.links")}</p>
                    {links}
                  </div>
                );
              })()}
            </div>
          </Section>
        ) : null}

        {stage === 1 ? (
          <>
            <Section>
              <div id="launch-assets">
                <p className="mb-3 text-xs text-[#9BA19A]">{ui.t("table.picker.sourcesNote")}</p>
                <AssetPicker
                  ui={ui}
                  data={picker.data}
                  queryKey={picker.queryKey}
                  lookupQuery={picker.lookupQuery}
                  pickScope={pickScope}
                  setPickScope={setPickScope}
                  query={query}
                  setQuery={setQuery}
                  sort={picker.sort}
                  setSort={picker.setSort}
                  selected={selectedRows}
                  picks={form.picks.length}
                  max={MAX_ASSETS}
                  attention={false}
                  full={full}
                  toggle={togglePick}
                  blocked={settlementBlocked}
                  title={feeVault ? vaultSteps[1] : undefined}
                />
                {hasFusionPick && <NestedFusionDisclosure />}
                {form.picks.length > 0 && (
                  <ul className="mt-3 space-y-2 text-sm" aria-live="polite" aria-label={ui.t("launch.route.label")}>
                    {form.picks.map(({ asset }) => {
                      const result = basketEligibility[low(asset)];
                      const symbol = snap.assets[low(asset)]?.symbol ?? asset;
                      // A usable asset needs no visible line; assistive technology still hears that its check passed.
                      if (result?.status === "available")
                        return (
                          <li key={asset} className="sr-only">
                            {symbol}: {ui.t("launch.route.available")}
                          </li>
                        );
                      if (result?.status !== "unavailable" && result?.status !== "error")
                        return (
                          <li key={asset} className="text-[#9BA19A]">
                            {ui.t("launch.route.checking", { symbol })}
                          </li>
                        );
                      return (
                        <li key={asset} className="text-amber-300">
                          <strong>{symbol}</strong>
                          {": "}
                          {result.status === "unavailable" ? result.reason : ui.t("launch.route.retry")}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {form.picks.some(({ asset }) =>
                  ["unavailable", "error"].includes(basketEligibility[low(asset)]?.status ?? ""),
                ) && (
                  <button
                    type="button"
                    onClick={() => setEligibilityRefresh((value) => value + 1)}
                    className="mt-2 text-sm underline"
                  >
                    {ui.t("launch.route.refresh")}
                  </button>
                )}
              </div>
            </Section>
            {form.picks.length ? (
              <div
                style={{
                  animation: "h-rise .35s cubic-bezier(.2,.8,.2,1) both",
                }}
              >
                <Section>
                  <div id="launch-weights">
                    <div className="flex items-start gap-2">
                      <h3 className="text-base font-bold leading-snug">
                        {ui.t(feeVault ? "vaultLaunch.composition" : "launch.sec.weights")}
                      </h3>
                    </div>
                    <p className="mt-1 text-xs leading-5 text-[#9BA19A]">{ui.t("launch.weights.hint")}</p>
                    <FillSplit
                      ui={ui}
                      rows={pickRows}
                      values={pickValues}
                      onChange={setPickValues}
                      mustFill
                      fillerLabel={ui.t("launch.weights.unassigned")}
                      fillerHint={ui.t("launch.weights.fillerHint")}
                      locked={locked}
                      onToggleLock={(id) =>
                        setLocked((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(id)) next.add(id);
                          return next;
                        })
                      }
                      onRemove={(id) => {
                        const pick = form.picks.find((item) => low(item.asset) === id);
                        if (pick) togglePick(pick.asset);
                      }}
                    />
                  </div>
                </Section>
              </div>
            ) : null}
          </>
        ) : null}

        {stage === 2 ? (
          <Section>
            {feeVault ? (
              <div id="launch-fees" className="space-y-3">
                {secTitle(
                  3,
                  "fees",
                  <span className="break-all font-mono text-xs text-[#9BA19A]">{ticker || "—"} / USDC</span>,
                  ui.t("vaultLaunch.tradingFee"),
                )}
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
              {feeVault ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-bold leading-snug">
                    <SecNo n={4} />
                    {vaultSteps[3]}
                  </h3>
                  <button
                    type="button"
                    onClick={editBasket}
                    className={cx(
                      "inline-flex h-8 items-center border border-white/15 px-3 text-xs font-semibold text-[#9BA19A] hover:border-white/30",
                      R_CTRL,
                    )}
                  >
                    {ui.t("vaultLaunch.editBasket")}
                  </button>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-3">
                    {form.imagePreview ? (
                      <img
                        src={form.imagePreview}
                        alt=""
                        className="h-14 w-14 shrink-0 border border-white/15 object-cover"
                      />
                    ) : (
                      <span className="grid h-14 w-14 shrink-0 place-items-center border-2 border-dashed border-white/20 text-[#7C827C]">
                        <ImagePlus aria-hidden="true" className="h-5 w-5" />
                      </span>
                    )}
                    <div className="min-w-0">
                      <p className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#7C827C]">
                        {ui.t("launch.sum.title")}
                      </p>
                      <p className="mt-1 break-words text-xl font-black leading-tight">
                        {form.name.trim() || ui.t("launch.unnamed")}{" "}
                        <span className="font-mono text-sm text-[#9BA19A]">{form.symbol.trim() || "—"}</span>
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
                    <span className="mt-1.5 block truncate text-xs text-[#9BA19A]">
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
                    client={ctx.indexClient}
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
