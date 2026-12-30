"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Option as Maybe } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { assetCandidateRegistry, type AssetViewQuery } from "../assets/views";
import { type AssetSort } from "../assetTable/sorts";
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
} from "../core";
import { type LaunchAction } from "../index/OriginalIndexLaunchReview";
import { useIndexBasketEligibility } from "../index/useIndexBasketEligibility";
import { isFeeVault, VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE, vaultFeeInput } from "../index/vaultFees";
import type { LaunchEvidence } from "../live/launchReceipt";
import type { Ctx } from "../shell/context";
import { removeSaved } from "../shell/storage";
import { bpsText, evenBps } from "./bps";
import { LAUNCH_DRAFT, type LaunchDraft, persistLaunchDraft, readLaunchDraft } from "./launchDraft";
import { readImagePreview } from "./launchImage";
import { openVerifiedLaunch } from "./openVerifiedLaunch";
import { scrollToSection, STAGE_OF } from "./launchSections";
import { pickerMetadata } from "./picker";
import { suggestTicker } from "./suggestTicker";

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

export interface PickerControls {
  pickScope: PickerScope;
  setPickScope: (scope: PickerScope) => void;
  query: string;
  setQuery: (query: string) => void;
  picker: PickerData;
}

export function useCreateFlow(ctx: Ctx, picker: PickerData, setPickScope: PickerControls["setPickScope"]) {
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
  const {
    results: basketEligibility,
    select,
    deselect,
  } = useIndexBasketEligibility(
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
  }, [created, form, total, symbolEdited, snap.assets]);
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
    if (has) deselect(asset);
    else {
      const row = pages.flatMap((page) => page.rows).find((entry) => same(entry.identity.address, asset));
      if (row) select(asset, row);
    }
    setSelectedMetadata((previous) => {
      const next = { ...previous };
      if (has) delete next[low(asset)];
      else if (snap.assets[low(asset)]) next[low(asset)] = pickerMetadata(snap.assets[low(asset)]);
      return next;
    });
    const picks = has ? form.picks.filter((item) => !same(item.asset, asset)) : [...form.picks, { asset, weight: "0" }];
    // Until a weight is set by hand the basket stays an even split, so most launches need no weighting at all.
    const untouched = locked.size === 0 && pickValues.every((v, i) => v === evenBps(pickValues, 10_000)[i]);
    const split = evenBps(
      picks.map(() => 0),
      10_000,
    );
    set({ picks: untouched ? picks.map((item, i) => ({ ...item, weight: bpsText(split[i]) })) : picks });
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
    currentHost.current.onLaunched(evidence.share);
    setCreated(evidence.share);
    removeSaved(draftKey);
  };
  const connectWallet = () => (wallet.isConnected ? ctx.switchNetwork() : ctx.connect());
  const startOver = () => {
    for (const pick of form.picks) deselect(pick.asset);
    setForm(startingForm());
    setImage({ status: "idle" });
    setPickScope("all");
    setTotal(DEFAULT_TOTAL);
    setSymbolEdited(false);
    setLocked(new Set());
  };

  const settlementBlocked = (address: Address) => (isUsd(snap, address) ? ui.t("table.picker.settlement") : undefined);
  return {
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
    image,
    pickImage,
    imageFailed,
    setImage,
    setName,
    symbolEdited,
    setSymbolEdited,
    selectedRows,
    full,
    togglePick,
    settlementBlocked,
    hasFusionPick,
    basketEligibility,
    setEligibilityRefresh,
    pickValues,
    setPickValues,
    locked,
    setLocked,
    executionVersion,
    editBasket,
    setLiveLaunch,
    onConfirmed,
    draftState,
    ready,
    connectWallet,
    liveLaunch,
    basketRoutesReady,
  };
}
