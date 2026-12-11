"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Github,
  Globe,
  ImagePlus,
  Landmark,
  Layers,
  MessageCircle,
  RefreshCw,
  Rocket,
  Send,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  Twitter,
  Wallet,
  X,
  Youtube,
} from "lucide-react";
import { Alert, Input } from "@/src/ui";
import { none, some, type CatalogQuery, type Option as Maybe } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { useAssetData } from "../assets/useAssetData";
import { assetCandidateRegistry, assetPickerQuery, type AssetDeploymentScope, type AssetViewQuery } from "../assets/views";
import { assetDeployment } from "../assetTable/deployment";
import { DEFAULT_ASSET_SORT, type AssetSort } from "../assetTable/sorts";
import { SEARCH_DELAY_MS, useDebouncedValue } from "../assetTable/useDebouncedValue";
import type { CatalogPickerAsset } from "../catalog/projection";
import { pickerRows, sourcesForScope, type PickerScope } from "../catalog/selection";
import type { CatalogDataValue } from "../catalog/snapshot-store";
import { mergeAsset, TRENDING_COVERAGE } from "../catalog/types";
import { useCatalog } from "../catalog/useCatalog";
import { ClankerTrendingTable } from "../ClankerTrendingTable";
import {
  type Address,
  type AssetInfo,
  buildPlan,
  type CreateForm,
  defaultForm,
  FEE_PRESETS,
  type FeeFields,
  type FeePreset,
  type Group,
  isUsd,
  LAUNCH_POOL_DEFAULT,
  LAUNCH_SIZE_DEFAULT,
  linkBad,
  type LinkKey,
  low,
  MAX_ASSETS,
  pctToBps,
  same,
  sizeFields,
  toNum,
  ZERO_ADDRESS,
} from "../core";
import { OriginalIndexLaunchReview } from "../index/OriginalIndexLaunchReview";
import { useIndexBasketEligibility } from "../index/useIndexBasketEligibility";
import { NestedFusionDisclosure } from "../live/H0MarketDetail";
import { originalV5FixedFields } from "../live/originalLaunch";
import { OriginalLaunchReview, type LaunchAction } from "../live/OriginalLaunchReview";
import type { LaunchEvidence } from "../live/launchReceipt";
import { useBasketEligibility } from "../live/useBasketEligibility";
import { registryAssets, configuredAssets } from "../registryAssets";
import type { Ctx } from "../shell/context";
import { assetName } from "../shell/labels";
import { txBusy, txLabel, useTx } from "../shell/tx";
import { BrandTile } from "../ui/BrandTile";
import { Button, TxButton } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { FilterRow } from "../ui/FilterRow";
import { Panel } from "../ui/Panel";
import { Row } from "../ui/Row";
import { SecNo } from "../ui/SectionTitle";
import { SPLIT_COLORS, SplitBar } from "../ui/SplitBar";
import { ACCENT_TEXT, QUIET_BTN, R_CTRL, R_PANEL, SHADES, TOOL_BTN } from "../ui/tokens";
import type { ViewMode } from "../ui/viewMode";
import { AssetPicker } from "./AssetPicker";
import { bpsText } from "./bps";
import { CatalogStatus, catalogEmptyLabel } from "./CatalogStatus";
import { FillSplit } from "./FillSplit";
import { Issues } from "./Issues";
import { LAUNCH_DRAFT, type LaunchDraft, readLaunchDraft } from "./launchDraft";
import { openVerifiedLaunch } from "./openVerifiedLaunch";
import {
  FEE_KEYS,
  GROUPS,
  LAUNCH_POOL_CHIPS,
  LAUNCH_SIZE_CHIPS,
  TAX_CHIPS,
  TAX_DAY_CHIPS,
} from "./launchOptions";
import {
  LAUNCH_STEPS,
  type LaunchSection,
  scrollToSection,
  SECTION_OF_ERROR,
  STAGE_OF,
} from "./launchSections";
import {
  CATALOG_SEARCH_DELAY_MS,
  isCatalogScope,
  NO_PICK_FILTERS,
  PICK_SORT_ICONS,
  PICKER_PAGE,
  pickerCatalogAsset,
  pickerCatalogQuery,
  pickerMetadata,
} from "./picker";
import { Section } from "./Section";
import { suggestTicker } from "./suggestTicker";

/** Where picker candidates come from: the unified load API, or the pre-3.1 catalog for rollback. */
type PickerData =
  | { kind: "unified"; data: AssetDataValue; queryKey: string; lookupQuery: Maybe<AssetViewQuery>; sort: AssetSort; setSort: (sort: AssetSort) => void }
  | { kind: "legacy"; catalog: CatalogDataValue; catalogQuery: CatalogQuery };

interface PickerControls {
  pickScope: PickerScope;
  setPickScope: (scope: PickerScope) => void;
  query: string;
  setQuery: (query: string) => void;
  picker: PickerData;
}

export function CreateView({ ctx, onBack }: { ctx: Ctx; onBack: () => void }) {
  const deployment = assetDeployment(ctx);
  return deployment.kind === "some"
    ? <UnifiedCreateView ctx={ctx} onBack={onBack} deployment={deployment.value} />
    : <LegacyCreateView ctx={ctx} onBack={onBack} />;
}

/** Picker rows come from the unified load API. Selected is local state; it keeps the last server query
 * alive, so returning to a source scope resumes the same snapshot page. */
function UnifiedCreateView({ ctx, onBack, deployment }: { ctx: Ctx; onBack: () => void; deployment: AssetDeploymentScope }) {
  const [query, setQuery] = useState("");
  const [selectedQuery, setSelectedQuery] = useState("");
  const [pickScope, setPickScope] = useState<PickerScope>("all");
  const [dataScope, setDataScope] = useState<Exclude<PickerScope, "selected">>("all");
  const [sort, setSort] = useState<AssetSort>(DEFAULT_ASSET_SORT);
  const search = useDebouncedValue(query.trim(), query.trim() ? SEARCH_DELAY_MS : 0);
  // Sources and order come from the picker destination; Trending is Clanker's provider ranking.
  const assetQuery = assetPickerQuery(deployment, dataScope, search, sort);
  const data = useAssetData(assetQuery.kind === "ok" ? some(assetQuery.value) : none());
  const lookup = assetPickerQuery(deployment, "all");
  const choose = (scope: PickerScope) => {
    setPickScope(scope);
    if (scope !== "selected") setDataScope(scope);
  };
  return <CreateFlow ctx={ctx} onBack={onBack} pickScope={pickScope} setPickScope={choose}
    query={pickScope === "selected" ? selectedQuery : query} setQuery={pickScope === "selected" ? setSelectedQuery : setQuery}
    picker={{ kind: "unified", data, queryKey: JSON.stringify(assetQuery.kind === "ok" ? assetQuery.value : dataScope),
      lookupQuery: lookup.kind === "ok" ? some(lookup.value) : none(), sort, setSort }} />;
}

/** Rollback path (`NEXT_PUBLIC_UNIFIED_ASSET_DATA=false` or no configured deployment): the pre-3.1 catalog
 * picker merged with the frontend registry. Retire with the frontend aggregators. */
function LegacyCreateView({ ctx, onBack }: { ctx: Ctx; onBack: () => void }) {
  const [query, setQuery] = useState("");
  const [pickScope, setPickScope] = useState<PickerScope>("all");
  // Selected and Fusion list local rows only; they keep the last catalog request rather than starting another.
  const [catalogQuery, setCatalogQuery] = useState(() => pickerCatalogQuery("all", ""));
  useEffect(() => {
    if (!isCatalogScope(pickScope)) return;
    const next = pickerCatalogQuery(pickScope, query);
    const timer = setTimeout(() => setCatalogQuery(next), next.search ? CATALOG_SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [pickScope, query]);
  // The wallet/network scope resets the catalog, so an older account's response cannot update this view.
  const catalog = useCatalog(catalogQuery, ctx.snap.scope ?? "");
  return <CreateFlow ctx={ctx} onBack={onBack} pickScope={pickScope} setPickScope={setPickScope} query={query} setQuery={setQuery}
    picker={{ kind: "legacy", catalog, catalogQuery }} />;
}

function CreateFlow({ ctx, onBack, pickScope, setPickScope, query, setQuery, picker }: { ctx: Ctx; onBack: () => void } & PickerControls) {
  const liveMode = ctx.backend.mode === "live";
  const indexMode = !!ctx.indexClient;
  const live = ctx.snap.live;
  const { ui, wallet } = ctx;
  const feed = pickScope === "trending" ? "trending" : "recent";
  const selectedVenue = ctx.launchpads?.selected ?? ctx.liveBackend?.manifest.venue ?? "clanker";
  const reviewSnapshot = live?.deployments?.[selectedVenue] ?? live;
  const showRegistry = pickScope === "fusion" || pickScope === "all";
  const sources = sourcesForScope(pickScope);
  const showCatalog = sources.length > 0;
  const [shown, setShown] = useState(PICKER_PAGE);
  const registry = useMemo(() => registryAssets(ctx.snap.live), [ctx.snap.live]);
  const configured = useMemo(() => configuredAssets(ctx.liveBackend?.manifest, ctx.snap.live), [ctx.liveBackend, ctx.snap.live]);
  const registryError = !ctx.snap.live ? "Fusion registry is unavailable."
    : ctx.snap.live.warnings.some(issue => issue.code === "MARKET_READ_FAILED" || issue.code === "DEPLOYMENT_READ_FAILED")
      ? "Some Fusion portfolios could not be verified." : "";
  const draftKey = `${ctx.snap.scope ? `${LAUNCH_DRAFT}:${ctx.snap.scope}` : LAUNCH_DRAFT}${indexMode ? ":deposit" : ""}`;
  const [saved] = useState(() => readLaunchDraft(draftKey));
  const [selectedMetadata, setSelectedMetadata] = useState<Record<string, AssetInfo>>(() =>
    Object.fromEntries(Object.entries(saved?.selectedAssets ?? {}).map(([key, asset]) => [key, pickerMetadata(asset)])));
  const catalogRowsLoaded = picker.kind === "legacy" ? picker.catalog.rows : undefined;
  const catalogAssets = useMemo(() => {
    const assets: Record<string, CatalogPickerAsset> = {};
    for (const row of catalogRowsLoaded ?? []) {
      const asset = pickerCatalogAsset(row, live?.chainId);
      assets[asset.address.toLowerCase()] = asset;
    }
    return assets;
  }, [catalogRowsLoaded, live?.chainId]);
  const catalogObservations = useMemo(() => new Map(Object.entries(catalogAssets).map(([key, asset]) => [key, asset.catalogRow])), [catalogAssets]);
  // Unified rows held in the bounded page buffer; selection metadata is retained separately.
  const unifiedPages = picker.kind === "unified" ? picker.data.pages : undefined;
  const snap = useMemo(() => {
    if (unifiedPages) {
      // Delivered rows supply identity for selection; saved selections and operator candidates keep their
      // metadata across page eviction and refresh. Observations are rendered from rows, never from this map.
      const retained: Record<string, AssetInfo> = { ...Object.fromEntries(Object.entries(configured).map(([key, asset]) => [key, pickerMetadata(asset)])), ...selectedMetadata };
      const assets = assetCandidateRegistry(unifiedPages.flatMap(page => page.rows), retained);
      return { ...ctx.snap, assets, factory: { ...ctx.snap.factory, candidates: Object.values(assets).map(asset => asset.address) } };
    }
    // Catalog rows own observations. Saved selections, operator candidates and registry
    // portfolios contribute metadata only, so a missing observation stays unavailable.
    const assets: Record<string, AssetInfo> = { ...catalogAssets };
    for (const [key, asset] of Object.entries(selectedMetadata)) {
      assets[key] ??= asset;
    }
    for (const [key, asset] of Object.entries(configured)) {
      // Public token names remain enrichment; operator category and provenance are retained.
      const metadata = pickerMetadata(asset);
      assets[key] = assets[key] ? mergeAsset(metadata, assets[key]) : metadata;
    }
    for (const [key, asset] of Object.entries(registry)) {
      const metadata = pickerMetadata(asset);
      assets[key] = assets[key] ? mergeAsset(assets[key], metadata) : metadata;
    }
    return { ...ctx.snap, assets, factory: { ...ctx.snap.factory, candidates: Object.values(assets).map(asset => asset.address) } };
  }, [ctx.snap, catalogAssets, registry, configured, selectedMetadata, unifiedPages]);
  const [form, setForm] = useState<CreateForm>(() =>
    ({ ...defaultForm(snap), ...saved?.form, ...(liveMode && originalV5FixedFields) }),
  );
  const [total, setTotal] = useState(saved?.total ?? (indexMode ? "850" : LAUNCH_SIZE_DEFAULT));
  const [eligibilityRefresh, setEligibilityRefresh] = useState(0);
  const nativeEligibility = useBasketEligibility(liveMode && !indexMode ? ctx.liveBackend : undefined, live?.block, form.picks.map(item => item.asset), eligibilityRefresh);
  const indexEligibility = useIndexBasketEligibility(ctx.indexClient, live?.block, form.picks.map(item => item.asset), eligibilityRefresh);
  const basketEligibility = indexMode ? indexEligibility : nativeEligibility;
  const basketRoutesReady = !liveMode || (form.picks.length > 0 && form.picks.every(item => basketEligibility[low(item.asset)]?.status === "available"));
  const [poolPct, setPoolPct] = useState(saved?.poolPct ?? LAUNCH_POOL_DEFAULT);
  const [symbolEdited, setSymbolEdited] = useState(
    saved?.symbolEdited ?? false,
  );
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [stage, setStage] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const formRef = useRef<HTMLDivElement | null>(null);
  const [pickFilters, setPickFilters] = useState(NO_PICK_FILTERS);
  const [pickView, setPickView] = useState<ViewMode>("list");
  const [pickMenu, setPickMenu] = useState<"sort" | "filter" | null>(null);
  const pickToolbarRef = useRef<HTMLDivElement | null>(null);
  const [image, setImage] = useState<{
    status: "idle" | "uploading" | "done" | "error";
    error?: string;
  }>(() => ({ status: saved?.form?.image ? "done" : "idle" }));
  const [sort, setSort] = useState<"cap" | "change" | "name">("cap");

  const [mining, setMining] = useState<{
    state: "idle" | "mining" | "found" | "unavailable";
    tried: number;
    salt?: Address;
    address?: Address;
  }>({ state: "idle", tried: 0 });
  const [created, setCreated] = useState<Address | null>(null);
  const cancelled = useRef(false);
  const tx = useTx(ctx);
  const plan = useMemo(() => liveMode ? null : buildPlan(snap, form), [liveMode, snap, form]);
  const set = (patch: Partial<CreateForm>) =>
    setForm((prev) => ({ ...prev, ...patch }));

  const [draftState, setDraftState] = useState<"saved" | "session">("saved");
  const [confirmReset, setConfirmReset] = useState(false);
  const saveDraft = () => {
    // Drafts keep identity metadata; observations are read again rather than restored as current.
    const selectedAssets = Object.fromEntries(form.picks.map(({ asset }) => low(asset))
      .filter(key => snap.assets[key]).map(key => [key, pickerMetadata(snap.assets[key])]));
    const draft: LaunchDraft = { form, total, poolPct, symbolEdited, selectedAssets };
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(draft));
      return "saved" as const;
    } catch {
      // A large image preview can exceed the storage quota: keep everything else.
      try {
        window.localStorage.setItem(
          draftKey,
          JSON.stringify({ ...draft, form: { ...form, imagePreview: "" } }),
        );
        return "saved" as const;
      } catch {
        return "session" as const;
      }
    }
  };
  // Drafts autosave silently on every change.
  useEffect(() => {
    if (!created) setDraftState(saveDraft());
  }, [created, form, total, poolPct, symbolEdited, snap.assets]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!confirmReset) return;
    const timer = setTimeout(() => setConfirmReset(false), 5000);
    return () => clearTimeout(timer);
  }, [confirmReset]);
  useEffect(() => {
    if (!pickMenu) return;
    const onDown = (event: MouseEvent) => {
      if (
        pickToolbarRef.current &&
        !pickToolbarRef.current.contains(event.target as Node)
      )
        setPickMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPickMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickMenu]);
  // Token image: preview locally, then pass it to the configured storage adapter.
  const pickImage = async (file: File) => {
    if (!ctx.backend.uploadImage && !liveMode) {
      setImage({status: "error", error: "err.modeNotConfigured"});
      return;
    }
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      setImage({ status: "error", error: "launch.image.badType" });
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      setImage({ status: "error", error: "launch.image.tooBig" });
      return;
    }
    const preview = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    set({ imagePreview: preview, image: "" });
    if (!ctx.backend.uploadImage) {
      setImage({ status: "done" });
      return;
    }
    setImage({ status: "uploading" });
    try {
      const uri = await ctx.backend.uploadImage(file);
      set({ image: uri });
      setImage({ status: "done" });
    } catch {
      setImage({ status: "error", error: "launch.image.failed" });
    }
  };

  // Prepare a synthetic identifier when the launch page opens.
  const startMining = async () => {
    if (liveMode || !snap.factory.identityReady) {
      setMining({ state: "unavailable", tried: 0 });
      return;
    }
    cancelled.current = false;
    setMining({ state: "mining", tried: 0 });
    const salt = await ctx.backend.mineSalt(
      snap.factory,
      `${Date.now()}:${Math.random()}`,
      (tried) => setMining((prev) => ({ ...prev, tried })),
      () => cancelled.current,
    );
    if (!salt) {
      setMining({
        state: cancelled.current ? "idle" : "unavailable",
        tried: 0,
      });
      return;
    }
    setMining({
      state: "found",
      tried: 0,
      salt,
      address: ctx.backend.predictToken(snap.factory, salt),
    });
  };
  useEffect(() => {
    if (!liveMode) void startMining();
    return () => {
      cancelled.current = true;
    };
  }, []);

  const ticker = form.symbol.trim().toUpperCase();
  const tickerTaken =
    !!ticker &&
    snap.indexes.some((index) => index.symbol.toUpperCase() === ticker);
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
    setSelectedMetadata(previous => {
      const next = { ...previous };
      if (has) delete next[low(asset)];
      else if (snap.assets[low(asset)]) next[low(asset)] = pickerMetadata(snap.assets[low(asset)]);
      return next;
    });
    set({
      picks: has
        ? form.picks.filter((item) => !same(item.asset, asset))
        : [...form.picks, { asset, weight: "0" }],
    });
    if (has)
      setLocked((prev) => {
        const next = new Set(prev);
        next.delete(low(asset));
        return next;
      });
  };
  const setName = (name: string) =>
    set(symbolEdited ? { name } : { name, symbol: suggestTicker(name) });
  const applySize = (nextTotal: string, nextPool: number) => {
    setTotal(nextTotal);
    setPoolPct(nextPool);
    set(sizeFields(nextTotal, nextPool, form.nav));
  };
  const feeValues = FEE_KEYS.map((key) => pctToBps(form[key]));
  const preset = (Object.keys(FEE_PRESETS) as FeePreset[]).find((id) =>
    (Object.keys(FEE_PRESETS[id]) as Array<keyof FeeFields>).every(
      (key) => pctToBps(FEE_PRESETS[id][key]) === pctToBps(form[key]),
    ),
  );
  const creatorBps = Math.max(
    0,
    10_000 - feeValues.reduce((sum, v) => sum + v, 0),
  );

  const assets = Object.values(snap.assets).filter((asset) => !isUsd(snap, asset.address));
  const registryKeys = new Set(Object.keys(registry));
  const catalogRows = [...new Set([...Object.keys(catalogAssets), ...((pickScope === "all" || pickScope === "stocks" || pickScope === "trending") ? Object.keys(configured) : [])])]
    .map(key => snap.assets[key]).filter(Boolean);
  const selectedRows = form.picks.map(item => snap.assets[low(item.asset)]).filter(Boolean);
  // Legacy only: the unified picker renders server pages and never merges, filters or sorts them locally.
  const matches = picker.kind === "legacy" ? pickerRows(pickScope, catalogRows, Object.keys(registry).map(key => snap.assets[key]).filter(Boolean), selectedRows,
    query, { ...pickFilters, eligibleOnly: liveMode ? false : pickFilters.eligibleOnly })
    .filter(asset => !isUsd(snap, asset.address) && (!liveMode || !pickFilters.eligibleOnly || basketEligibility[low(asset.address)]?.status === "available")) : [];
  const full = form.picks.length >= MAX_ASSETS;
  const hasFusionPick = picker.kind === "legacy" ? form.picks.some(item => registry[low(item.asset)])
    : form.picks.some(item => snap.assets[low(item.asset)]?.sources?.includes("fusion"));

  const errorsBySection = (plan?.errors ?? []).map((code) => ({
    code,
    section: SECTION_OF_ERROR[code] ?? "fees",
  }));
  const goStage = (n: number) => {
    if (n === stage) return;
    if (n > 1 && !basketRoutesReady) return;
    setDir(n > stage ? 1 : -1);
    setStage(n);
    const el = formRef.current;
    if (el && el.getBoundingClientRect().top < 0)
      window.scrollTo({
        top: el.getBoundingClientRect().top + window.scrollY - 12,
        behavior: "smooth",
      });
  };
  const goSection = (section: LaunchSection | "summary") => {
    if (section !== "summary" && STAGE_OF[section] !== stage) {
      goStage(STAGE_OF[section]);
      setTimeout(() => scrollToSection(section), 450);
    } else scrollToSection(section);
  };
  const sectionBad = (section: LaunchSection) =>
    errorsBySection.some((item) => item.section === section);
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const [liveLaunch, setLiveLaunch] = useState<LaunchAction>();
  const currentHost = useRef(ctx);
  currentHost.current = ctx;
  const onConfirmed = (evidence: LaunchEvidence) => {
    if (!openVerifiedLaunch(currentHost.current, evidence)) return;
    setCreated(evidence.share);
    try { window.localStorage.removeItem(draftKey); } catch { /* Storage is optional. */ }
  };
  const launch = () => {
    if (!wallet.isConnected) return ctx.connect();
    if (wallet.isWrongNetwork) return ctx.switchNetwork();
    const salt = mining.salt;
    if (!salt || !plan) return;
    void tx.run(
      async (onStep) => {
        setCreated(await ctx.backend.create(plan, form, salt, onStep));
        try {
          window.localStorage.removeItem(draftKey);
        } catch {
          /* nothing to clear */
        }
      },
      "toast.created",
      { ticker },
    );
  };
  const startOver = () => {
    setForm({ ...defaultForm(snap), ...(liveMode && originalV5FixedFields) });
    setImage({ status: "idle" });
    setPickFilters(NO_PICK_FILTERS);
    setPickScope("all");
    setTotal(indexMode ? "850" : LAUNCH_SIZE_DEFAULT);
    setPoolPct(LAUNCH_POOL_DEFAULT);
    setSymbolEdited(false);
    setLocked(new Set());
  };

  const legacyCatalog = picker.kind === "legacy" ? picker.catalog : undefined;
  const catalogPages = legacyCatalog?.pages ?? [];
  const localMore = matches.length > shown;
  const catalogStatus = legacyCatalog?.state.status;
  const catalogBusy = showCatalog && (catalogStatus === "loading" || catalogStatus === "refreshing");
  // A failed read stops automatic paging; Retry starts again from the first page.
  const catalogFailed = catalogStatus === "failed" || catalogStatus === "refresh-failed";
  const lastCatalogPage = catalogPages.at(-1)?.page;
  const nextCursor = lastCatalogPage?.nextCursor.kind === "some" ? lastCatalogPage.nextCursor.value : undefined;
  // A cursor that was already followed would page forever; stop and offer Retry instead.
  const repeatedPage = nextCursor !== undefined &&
    catalogPages.some(({ page }) => page.query.cursor.kind === "some" && page.query.cursor.value === nextCursor);
  const catalogIncomplete = showCatalog && (catalogFailed || repeatedPage ||
    catalogPages.some(({ page }) => page.coverage === "partial" || page.freshness.status === "cached"));
  const remoteMore = showCatalog && !catalogFailed && !repeatedPage && nextCursor !== undefined;
  const hasMore = picker.kind === "legacy" && (localMore || remoteMore);
  const pickerError = showRegistry ? registryError : "";
  const loadMore = () => {
    setShown(previous => previous + PICKER_PAGE);
    if (remoteMore && matches.length < shown + PICKER_PAGE) legacyCatalog?.loadNextPage();
  };
  const settlementBlocked = (address: Address) => isUsd(snap, address) ? ui.t("table.picker.settlement") : undefined;
  useEffect(() => {
    setShown(PICKER_PAGE);
  }, [query, pickFilters, pickScope, sort]);

  if (created) {
    return (
      <Panel className="flex flex-col items-start gap-3" role="status">
        <Sparkles aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-xl font-black">
          {ui.t("create.doneTitle", { ticker })}
        </h2>
        <p className="text-sm leading-6 text-[#9BA19A]">
          {liveMode ? `Confirmed portfolio token ${created}` : ui.t("create.doneBody")}
        </p>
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
              setMining({ state: "idle", tried: 0 });
              if (!liveMode) void startMining();
            }}
          >
            {ui.t("create.another")}
          </Button>
        </div>
      </Panel>
    );
  }

  const launchLabel = !wallet.isConnected
    ? ui.t("wallet.connect")
    : wallet.isWrongNetwork
      ? ui.t("wallet.switch")
      : ui.t("create.launch");
  const launchDisabled =
    ready && (!plan?.ok || mining.state !== "found" || txBusy(tx.state));
  const secTitle = (n: number, key: LaunchSection, right?: ReactNode) => (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex items-start gap-2">
        <h3 className="text-base font-bold leading-snug">
          <SecNo n={n} />
          {ui.t(`launch.sec.${key}`)}
          {sectionBad(key) ? (
            <span
              aria-hidden="true"
              className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
            />
          ) : null}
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

  const stepNames = LAUNCH_STEPS.map((key, i) => indexMode && i === 2 ? "Budget" : ui.t(`launch.step.${key}`));
  const stepAnim = {
    animation: `${dir > 0 ? "h-step-next" : "h-step-prev"} .42s cubic-bezier(.2,.8,.2,1) both`,
  };
  const PickSortIcon = PICK_SORT_ICONS[sort];
  const pickFilterCount =
    pickFilters.groups.length +
    (pickFilters.eligibleOnly ? 1 : 0) +
    (pickFilters.minCap ? 1 : 0) +
    (pickFilters.gainers ? 1 : 0);
  const toolBtn = TOOL_BTN;
  const links: Array<{
    key: LinkKey;
    icon: typeof Globe;
    placeholder: string;
  }> = [
    { key: "website", icon: Globe, placeholder: "https://" },
    { key: "twitter", icon: Twitter, placeholder: "https://x.com/…" },
    { key: "telegram", icon: Send, placeholder: "https://t.me/…" },
    { key: "github", icon: Github, placeholder: "https://github.com/…" },
    { key: "youtube", icon: Youtube, placeholder: "https://youtube.com/…" },
    { key: "debox", icon: MessageCircle, placeholder: "https://debox.pro/…" },
  ];

  return (
    <div
      ref={formRef}
      className={cx(
        R_PANEL,
        "min-w-0 overflow-hidden border border-white/[0.08] bg-[#0A0C0B]",
      )}
    >
      <style>
        {
          "@keyframes h-step-next{from{opacity:0;transform:translateX(32px)}to{opacity:1;transform:none}}@keyframes h-step-prev{from{opacity:0;transform:translateX(-32px)}to{opacity:1;transform:none}}@keyframes h-rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:reduce){[data-fusion-step]{animation:none!important}}"
        }
      </style>
      <Section first>
        <div className="flex items-center gap-2.5">
          <BrandTile />
          <h2 className="text-2xl font-black leading-tight">
            {ui.t("create.title")}
          </h2>
        </div>
        {/* Native Fusion launches use Clanker only; there is no venue choice. Bankr and Stocks assets remain
            selectable as constituents, and existing Bankr positions keep their detail actions. */}
        {liveMode && !indexMode && selectedVenue !== "clanker" && (
          <div className="mt-4">
            <Alert tone="warning">
              {ui.t("launch.clankerOnly")}{" "}
              {ctx.launchpads?.options.some(option => option.venue === "clanker" && option.available) && (
                <button type="button" onClick={() => ctx.launchpads?.select("clanker")} className="underline">{ui.t("launch.useClanker")}</button>
              )}
            </Alert>
          </div>
        )}
        <div className="mt-4">
          <nav
            aria-label={ui.t("launch.stepsLabel")}
            className="grid gap-1.5"
            style={{
              gridTemplateColumns: `repeat(${LAUNCH_STEPS.length}, minmax(0, 1fr))`,
            }}
          >
            {LAUNCH_STEPS.map((key, n) => {
              const bad = errorsBySection.some(
                (item) => STAGE_OF[item.section] === n,
              );
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => goStage(n)}
                  disabled={n > 1 && !basketRoutesReady}
                  aria-current={n === stage ? "step" : undefined}
                  aria-label={`${String(n + 1).padStart(2, "0")} ${stepNames[n]}`}
                  className="group flex min-h-[44px] min-w-0 flex-col gap-1.5 text-left lg:min-h-0"
                >
                  <span
                    data-fusion-bar=""
                    className={cx(
                      "block h-1.5 w-full transition-colors",
                      n <= stage
                        ? "bg-[var(--fusion-accent,#D0FF00)]"
                        : "bg-white/10 group-hover:bg-white/25",
                    )}
                  />
                  <span
                    className={cx(
                      "flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-bold uppercase tracking-wider",
                      n === stage
                        ? "text-white"
                        : "text-[#7C827C] group-hover:text-white",
                    )}
                  >
                    <span className={n <= stage ? ACCENT_TEXT : undefined}>
                      {String(n + 1).padStart(2, "0")}
                    </span>
                    <span className="hidden truncate sm:inline">
                      {stepNames[n]}
                    </span>
                    {bad && n !== stage && n < stage ? (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 bg-[#F0B90B]"
                      />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </nav>
          <p className="mt-2 font-mono text-xs font-bold uppercase tracking-wider sm:hidden">
            <span className={ACCENT_TEXT}>
              {String(stage + 1).padStart(2, "0")}
            </span>{" "}
            {stepNames[stage]}
            <span className="text-[#7C827C]">
              {" "}
              / {String(LAUNCH_STEPS.length).padStart(2, "0")}
            </span>
          </p>
        </div>
      </Section>

      <div key={`step-${stage}`} data-fusion-step="" style={stepAnim}>
        {stage === 0 ? (
          <Section className="space-y-5">
            <div id="launch-identity" className="space-y-5">
              {secTitle(1, "identity")}
              <div className="flex flex-wrap items-start gap-4">
                <label
                  htmlFor="launch-image"
                  className={cx(
                    "relative grid h-28 w-28 shrink-0 cursor-pointer place-items-center overflow-hidden border-2 border-dashed",
                    form.imagePreview
                      ? "border-white/15"
                      : "border-white/30 hover:border-white/60",
                  )}
                >
                  {form.imagePreview ? (
                    <img
                      src={form.imagePreview}
                      alt=""
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="flex flex-col items-center gap-1 px-2 text-center text-xs text-[#9BA19A]">
                      <ImagePlus aria-hidden="true" className="h-6 w-6" />
                      {ui.t("launch.image.choose")}
                    </span>
                  )}
                  {image.status === "uploading" ? (
                    <span className="absolute inset-0 grid place-items-center bg-black/60 font-mono text-[11px]">
                      {ui.t("launch.image.uploading")}
                    </span>
                  ) : null}
                </label>
                <input
                  id="launch-image"
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  className="sr-only"
                  onChange={(event: {
                    target: { files: FileList | null; value: string };
                  }) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void pickImage(file);
                  }}
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-sm font-semibold">
                    {ui.t("launch.image.label")}{" "}
                    <span className={ACCENT_TEXT}>*</span>
                  </p>
                  <p className="text-xs leading-5 text-[#9BA19A]">
                    {indexMode ? "Choose an image for your portfolio. On the local fork, this app stores the image with your identity metadata." : ui.t(liveMode ? "launch.image.draftHint" : "launch.image.hint")}
                  </p>
                  {image.status === "error" ? (
                    <p className="text-xs text-[#FF9AA6]">
                      {ui.t(image.error ?? "launch.image.failed")}
                    </p>
                  ) : null}
                  {form.image ? (
                    <p className="text-[11px] text-[#7C827C]">
                      <Check
                        aria-hidden="true"
                        className={cx("mr-1 inline h-3 w-3", ACCENT_TEXT)}
                      />
                      {ui.t("launch.image.done")}
                    </p>
                  ) : null}
                  <div className="flex gap-2 pt-1">
                    <label
                      htmlFor="launch-image"
                      className={cx(
                        "inline-flex h-8 cursor-pointer items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                        R_CTRL,
                      )}
                    >
                      <ImagePlus aria-hidden="true" className="h-3.5 w-3.5" />
                      {ui.t(
                        form.imagePreview
                          ? "launch.image.replace"
                          : "launch.image.choose",
                      )}
                    </label>
                    {form.imagePreview ? (
                      <button
                        type="button"
                        onClick={() => {
                          set({ image: "", imagePreview: "" });
                          setImage({ status: "idle" });
                        }}
                        className={cx(
                          "inline-flex h-8 items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                          R_CTRL,
                        )}
                      >
                        <X aria-hidden="true" className="h-3.5 w-3.5" />
                        {ui.t("launch.image.remove")}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
              {indexMode && <Field id="fusion-create-image-url" label="Published image URL" inputMode="text"
                hint="Optional HTTPS or IPFS URL. On the local fork, uploaded images are saved with your portfolio metadata by this app."
                value={form.image} onChange={image => { set({ image, ...(image && { imagePreview: image.startsWith("https://") ? image : "" }) }); setImage({ status: image ? "done" : "idle" }); }} />}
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
                  hint={
                    tickerTaken
                      ? ui.t("launch.symbolTaken")
                      : symbolEdited
                        ? ui.t("launch.symbolRule")
                        : ui.t("launch.symbolSuggested")
                  }
                  value={form.symbol}
                  onChange={(symbol) => {
                    setSymbolEdited(symbol !== "");
                    set({
                      symbol: Array.from(symbol.replace(/\s/g, ""))
                        .slice(0, 10)
                        .join(""),
                    });
                  }}
                  inputMode="text"
                />
              </div>
              <div>
                <label
                  htmlFor="fusion-create-description"
                  className="text-xs text-[#9BA19A]"
                >
                  {ui.t("launch.tokenDescription")}
                </label>
                <textarea
                  id="fusion-create-description"
                  rows={3}
                  maxLength={500}
                  value={form.description}
                  onChange={(event: { target: { value: string } }) =>
                    set({ description: event.target.value })
                  }
                  className={cx(
                    "mt-1 w-full resize-y border border-white/15 bg-black/50 px-3 py-2 text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]",
                    R_CTRL,
                  )}
                />
              </div>
              <div>
                <p className="text-xs text-[#9BA19A]">{ui.t("launch.links")}</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {links.map(({ key, icon: Icon, placeholder }) => (
                    <div key={key}>
                      <label
                        className={cx(
                          "flex h-11 items-center gap-2 border bg-black/50 pl-3",
                          R_CTRL,
                          linkBad(form[key])
                            ? "border-[#F6465D]/60"
                            : "border-white/15 focus-within:border-[var(--fusion-accent,#D0FF00)]",
                        )}
                      >
                        <Icon
                          aria-hidden="true"
                          className="h-4 w-4 shrink-0 text-[#9BA19A]"
                        />
                        <span className="sr-only">
                          {ui.t(`launch.link.${key}`)}
                        </span>
                        <input
                          type="url"
                          inputMode="url"
                          autoComplete="off"
                          placeholder={`${ui.t(`launch.link.${key}`)} · ${placeholder}`}
                          value={form[key]}
                          onChange={(event: { target: { value: string } }) =>
                            set({
                              [key]: event.target.value,
                            } as Partial<CreateForm>)
                          }
                          className="h-full min-w-0 flex-1 border-0 bg-transparent pr-3 text-sm text-white outline-none"
                          style={{
                            border: 0,
                            background: "transparent",
                            boxShadow: "none",
                          }}
                        />
                      </label>
                      {linkBad(form[key]) ? (
                        <p className="mt-1 text-xs text-[#FF9AA6]">
                          {ui.t("launch.linkBad")}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 1 ? (
          <>
            <Section>
              <div id="launch-assets">
                <p className="mb-3 text-xs text-[#9BA19A]">Base constituent candidates from Clanker, Bankr, stock components and verified Fusion registries. Selection does not grant trading or vault eligibility.</p>
                {picker.kind === "unified" ? (
                  <AssetPicker ui={ui} data={picker.data} queryKey={picker.queryKey} lookupQuery={picker.lookupQuery} pickScope={pickScope} setPickScope={setPickScope} query={query} setQuery={setQuery}
                    sort={picker.sort} setSort={picker.setSort} selected={selectedRows} picks={form.picks.length} max={MAX_ASSETS}
                    attention={sectionBad("assets")} full={full} toggle={togglePick} blocked={settlementBlocked} />
                ) : <>
                {showCatalog && <CatalogStatus state={picker.catalog.state} sources={picker.catalogQuery.sources} pages={picker.catalog.pages} rows={picker.catalog.rows} repeatedPage={repeatedPage} onRetry={picker.catalog.refresh} />}
                {pickScope === "trending" && <p className="mb-3 text-xs text-[#9BA19A]">{TRENDING_COVERAGE}</p>}
                {pickScope === "stocks" && <p className="mb-3 text-xs text-[#9BA19A]">Stock classification comes from Bankr's component catalog. Fusion capability remains unknown until this deployment independently admits and simulates the asset.</p>}
                {showRegistry && registryError && <div role="alert" className="mb-3 text-sm text-[#FF9AA6]">{registryError} <button type="button" onClick={ctx.refresh} className="underline">Retry</button></div>}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="flex items-start gap-2">
                    <h3
                      className="text-base font-bold leading-snug"
                      title={ui.t("create.pickHint", { max: MAX_ASSETS })}
                    >
                      <SecNo n={2} />
                      {ui.t("launch.sec.assets")}
                      {sectionBad("assets") ? (
                        <span
                          aria-hidden="true"
                          className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
                        />
                      ) : null}
                    </h3>
                  </div>
                  <span
                    className={cx(
                      "font-mono text-xs font-bold",
                      full ? ACCENT_TEXT : "text-[#9BA19A]",
                    )}
                  >
                    {ui.t("launch.picked", {
                      n: form.picks.length,
                      max: MAX_ASSETS,
                    })}
                  </span>
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <div
                    role="group"
                    aria-label={ui.t("launch.sec.assets")}
                    className="flex min-w-0 flex-wrap gap-1"
                  >
                    {(["all", "selected", "clanker", "bankr", "stocks", "trending", "fusion"] as const).map((id) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={pickScope === id}
                        onClick={() => setPickScope(id)}
                        className={toolBtn}
                      >
                        {id === "all" ? (
                          <Layers aria-hidden="true" className="h-3.5 w-3.5" />
                        ) : (
                          <Check aria-hidden="true" className="h-3.5 w-3.5" />
                        )}
                        {id === "fusion" ? "Fusion" : id === "clanker" ? "Clanker" : id === "bankr" ? "Bankr" : id === "stocks" ? "Stocks" : id === "trending" ? "Trending" : ui.t(`launch.pickScope.${id}`)}
                        {id === "selected" ? (
                          <span className="font-bold">{form.picks.length}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                </div>
                <div
                  ref={pickToolbarRef}
                  className="relative mt-2 flex flex-wrap items-center gap-2"
                >
                  <Input
                    aria-label={ui.t("launch.searchLabel")}
                    maxLength={64}
                    placeholder={ui.t("launch.search", { n: assets.length })}
                    autoComplete="off"
                    value={query}
                    onChange={(event: { target: { value: string } }) => {
                      setQuery(event.target.value);
                      setShown(PICKER_PAGE);
                    }}
                    className="h-9 min-w-[180px] flex-1"
                  />
                  <span className="px-3 text-xs font-bold text-lime-300">{pickScope === "selected" ? "Your selections" : pickScope === "fusion" ? "Registered portfolios" : feed === "trending" ? "Blended discovery" : "Loaded source order"}</span>
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={pickMenu === "filter"}
                    onClick={() =>
                      setPickMenu(pickMenu === "filter" ? null : "filter")
                    }
                    className={toolBtn}
                  >
                    <SlidersHorizontal
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                    />
                    {ui.t("discover.filters")}
                    {pickFilterCount ? (
                      <span className="grid h-5 min-w-[20px] place-items-center bg-[var(--fusion-accent,#D0FF00)] px-1 text-[11px] font-black text-[#070808]">
                        {pickFilterCount}
                      </span>
                    ) : null}
                  </button>
                  {pickMenu === "filter" ? (
                    <div
                      role="dialog"
                      aria-label={ui.t("discover.filters")}
                      className="fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[360px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
                        <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                          <SlidersHorizontal
                            aria-hidden="true"
                            className="h-4 w-4"
                          />
                          {ui.t("discover.filters")}
                        </span>
                        <button
                          type="button"
                          aria-label={ui.t("common.close")}
                          onClick={() => setPickMenu(null)}
                          className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
                        >
                          <X aria-hidden="true" className="h-4 w-4" />
                        </button>
                      </div>
                      <div className="space-y-4 p-4">
                        <FilterRow icon={Layers} label={ui.t("launch.filter")}>
                          <div className="flex flex-wrap gap-1.5">
                            {(liveMode ? (["stock", "graduate"] as Group[]) : GROUPS).map((group) => (
                              <button
                                key={group}
                                type="button"
                                aria-pressed={pickFilters.groups.includes(
                                  group,
                                )}
                                onClick={() =>
                                  setPickFilters({
                                    ...pickFilters,
                                    groups: pickFilters.groups.includes(group)
                                      ? pickFilters.groups.filter(
                                          (g) => g !== group,
                                        )
                                      : [...pickFilters.groups, group],
                                  })
                                }
                                className={cx(
                                  "h-9 border border-white/15 px-3 text-sm hover:border-white/30",
                                  R_CTRL,
                                )}
                              >
                                {ui.t(`group.${group}`)}
                              </button>
                            ))}
                          </div>
                        </FilterRow>
                        <FilterRow
                          icon={Landmark}
                          label="Minimum provider supply value (USD)"
                        >
                          <ChipRow
                            label="Minimum provider supply value (USD)"
                            value={pickFilters.minCap}
                            options={[0, 1e6, 1e7, 1e8]}
                            onChange={(minCap) =>
                              setPickFilters({ ...pickFilters, minCap })
                            }
                            format={(n) =>
                              n ? `$${ui.f.big(n)}+` : ui.t("filter.any")
                            }
                          />
                        </FilterRow>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <button
                            type="button"
                            aria-pressed={pickFilters.eligibleOnly}
                            onClick={() =>
                              setPickFilters({
                                ...pickFilters,
                                eligibleOnly: !pickFilters.eligibleOnly,
                              })
                            }
                            className={cx(
                              "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                              R_CTRL,
                            )}
                          >
                            <Check aria-hidden="true" className="h-4 w-4" />
                            {liveMode ? "Route checked" : ui.t("launch.filter.eligible")}
                          </button>
                          <button
                            type="button"
                            aria-pressed={pickFilters.gainers}
                            onClick={() =>
                              setPickFilters({
                                ...pickFilters,
                                gainers: !pickFilters.gainers,
                              })
                            }
                            className={cx(
                              "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                              R_CTRL,
                            )}
                          >
                            <TrendingUp
                              aria-hidden="true"
                              className="h-4 w-4"
                            />
                            {ui.t("launch.filter.gainers")}
                          </button>
                        </div>
                      </div>
                      <p className="px-4 pb-3 text-xs text-[#9BA19A]">Value and gainers filters exclude unknown data. USD values are provider observations. Every selected asset is checked separately in launch review.</p>
                      <div className="sticky bottom-0 flex items-center gap-2 border-t border-white/10 bg-[#0A0C0B] px-4 py-3">
                        <Button
                          data-fusion-btn="secondary"
                          variant="outline"
                          disabled={!pickFilterCount}
                          onClick={() => setPickFilters(NO_PICK_FILTERS)}
                        >
                          <RefreshCw aria-hidden="true" className="h-4 w-4" />
                          {ui.t("filter.reset")}
                        </Button>
                        <Button
                          data-fusion-btn="primary"
                          className="flex-1"
                          onClick={() => setPickMenu(null)}
                        >
                          {ui.t("launch.filter.show", {
                            n: ui.f.int(matches.length),
                          })}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>

                {hasFusionPick && <NestedFusionDisclosure />}
                <ClankerTrendingTable
                  key={pickScope + query}
                  feedLabel={pickScope}
                  emptyLabel={pickScope === "fusion" && !registryKeys.size ? "No Fusion portfolios registered." : showCatalog ? catalogEmptyLabel(picker.catalog.state) : undefined}
                  assets={matches}
                  observations={catalogObservations}
                  visibleCount={shown}
                  incomplete={catalogIncomplete || !!pickerError}
                  selected={form.picks.map(item => item.asset)}
                  toggle={togglePick}
                  full={full}
                  loading={catalogBusy}
                  error={pickerError}
                  hasMore={hasMore}
                  loadMore={loadMore}
                />
                </>}
                {picker.kind === "unified" && hasFusionPick && <NestedFusionDisclosure />}
                <p className="mt-2 text-xs leading-5 text-[#7C827C]">
                  Your selections and weights are saved in this draft. Selected assets are checked for a supported USDC funding route. Review quotes the actual purchase amount automatically.
                </p>
                {liveMode && form.picks.length > 0 && <ul className="mt-3 space-y-2 text-sm" aria-live="polite" aria-label="Selected asset funding routes">
                  {form.picks.map(({ asset }) => {
                    const result = basketEligibility[low(asset)];
                    return <li key={asset} className={(result?.status === "unavailable" || result?.status === "error") ? "text-amber-300" : "text-[#9BA19A]"}>
                      <strong>{snap.assets[low(asset)]?.symbol ?? asset}</strong>{": "}
                      {result?.status === "available" ? `${result.description}. Purchase quote pending Review.` : (result?.status === "unavailable" || result?.status === "error") ? result.reason : "Checking USDC funding route…"}
                    </li>;
                  })}
                </ul>}
                {liveMode && form.picks.length > 0 && <button type="button" onClick={() => setEligibilityRefresh(value => value + 1)} className="mt-2 text-sm underline">Refresh eligibility</button>}
                {hasMore && <button type="button" disabled={catalogBusy} onClick={loadMore} className="mt-3 border border-white/20 px-4 py-2 text-sm">Load more assets</button>}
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
                        {ui.t("launch.sec.weights")}
                        {sectionBad("weights") ? (
                          <span
                            aria-hidden="true"
                            className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
                          />
                        ) : null}
                      </h3>
                    </div>
                    <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
                      {ui.t("launch.weights.hint")}
                    </p>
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
                      onRemove={(id) =>
                        togglePick(
                          form.picks.find((item) => low(item.asset) === id)!
                            .asset,
                        )
                      }
                    />
                  </div>
                </Section>
              </div>
            ) : null}
          </>
        ) : null}

        {stage === 2 && indexMode ? (
          <Section>
            <div id="launch-size" className="space-y-3">
              {secTitle(3, "size")}
              <Field id="fusion-create-budget" label="Initial backing budget" suffix="USDC"
                hint="The maximum USDC you authorize for the basket purchase, including slippage. Unspent USDC returns to your wallet."
                value={total} onChange={setTotal} />
              <Field id="fusion-create-slippage" label="Slippage" suffix="%"
                value={form.slippage} onChange={slippage => set({ slippage })} />
              <p className="text-xs leading-5 text-[#9BA19A]">You receive all initial portfolio shares. Their amount is calculated from the completed purchase. New deposits mint proportional shares and redemptions burn them.</p>
            </div>
          </Section>
        ) : null}

        {stage === 2 && liveMode && live && !indexMode ? (
          <Section>
            <div id="launch-size" className="space-y-3">
              {secTitle(3, "size")}
              <Field id="fusion-create-nav" label={`Initial backing per outstanding share (${live.quote.symbol})`}
                value={form.nav} onChange={nav => set({ nav })} />
              <Field id="fusion-create-seed" label="Initial outstanding shares"
                value={form.seed} onChange={seed => set({ seed })} />
              <Field id="fusion-create-creator" label="Creator allocation (shares)"
                hint="Bought for you at launch. The minimum accepted is this amount less the slippage below."
                value={form.creatorShares ?? ""} onChange={creatorShares => set({ creatorShares })} />
              <Field id="fusion-create-slippage" label="Slippage" suffix="%"
                hint="Applies to the basket purchase and to the minimum creator allocation."
                value={form.slippage} onChange={slippage => set({ slippage })} />
            </div>
            <div id="launch-fees" className="mt-5 space-y-3">
              {secTitle(4, "fees")}
              <p className="text-sm">Clanker V5 taxes are permanent. Native opening liquidity and holder rewards are shown in review.</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {(["buyTax", "sellTax"] as const).map(key =>
                  <Field key={key} id={`fusion-create-${key}`} label={ui.t(`create.${key}`)}
                    suffix="%" value={form[key]} onChange={value => set({ [key]: value })} />)}
              </div>
              <p className="text-xs leading-5 text-[#7C827C]">Native buy and sell fees are permanent once launched.</p>
              {selectedVenue === "clanker" && <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.antiSnipe === true} onChange={e => set({ antiSnipe: e.target.checked })} />
                Enable the native opening anti-snipe schedule
              </label>}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id="fusion-create-dividends" label={ui.t("split.dividends")}
                  suffix="%" value={form.dividends} onChange={dividends => set({ dividends })} />
                {selectedVenue === "clanker" && pctToBps(form.dividends) > 0 && <Field id="fusion-create-min-hold" label={ui.t("create.minHold")}
                  suffix="%" value={form.minHold} onChange={minHold => set({ minHold })} />}
              </div>
              {selectedVenue === "clanker" && pctToBps(form.dividends) > 0 && <p className="text-xs leading-5 text-[#7C827C]">Holder rewards pay in {live.quote.symbol}.</p>}
              <div className="grid gap-3 sm:grid-cols-2">
                {(["acc", "ret"] as const).map(key =>
                  <Field key={key} id={`fusion-create-${key}`} label={ui.t(`split.${key}`)}
                    suffix="%" value={form[key]} onChange={value => set({ [key]: value })} />)}
                {pctToBps(form.acc) + pctToBps(form.ret) > 0 && <Field id="fusion-create-min-strategy"
                  label="Minimum strategy balance" suffix={live.quote.symbol} value={form.minStrategy}
                  onChange={minStrategy => set({ minStrategy })} />}
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 2 && plan ? (
          <Section>
            <div id="launch-size">
              {secTitle(3, "size")}
              <label
                htmlFor="launch-total"
                className="mt-3 block text-sm font-semibold"
              >
                {ui.t("launch.size.q")}
              </label>
              <div className="mt-2 flex items-center gap-3">
                <Input
                  id="launch-total"
                  inputMode="decimal"
                  autoComplete="off"
                  value={total}
                  onChange={(event: { target: { value: string } }) =>
                    applySize(event.target.value, poolPct)
                  }
                  className="h-14 max-w-[240px] text-2xl font-bold"
                />
                <span className="text-sm font-semibold text-[#D4D4D4]">
                  {ui.t("unit.usd")}
                </span>
              </div>
              <div className="mt-2">
                <ChipRow
                  label={ui.t("launch.size.q")}
                  value={total}
                  options={LAUNCH_SIZE_CHIPS}
                  onChange={(t) => applySize(t, poolPct)}
                  format={(t) => Number(t).toLocaleString("en-US")}
                />
              </div>
              <p className="mt-4 text-xs text-[#9BA19A]">
                {ui.t("launch.size.poolShare")}
              </p>
              <div className="mt-1.5">
                <ChipRow
                  label={ui.t("launch.size.poolShare")}
                  value={poolPct}
                  options={LAUNCH_POOL_CHIPS}
                  onChange={(p) => applySize(total, p)}
                  format={(p) => `${p}%`}
                />
              </div>
              <div
                data-fusion-bar=""
                data-fusion-bar-text=""
                className="mt-4 flex h-6 w-full overflow-hidden border border-white/15 font-mono text-[11px] leading-6"
              >
                <span
                  className="truncate bg-[var(--fusion-accent,#D0FF00)] px-2 text-[#070808]"
                  style={{ width: `${100 - poolPct}%` }}
                >
                  {ui.t("launch.size.basket", {
                    v: ui.f.usd(toNum(plan.budget)),
                  })}
                </span>
                <span
                  className="truncate bg-[#9C85FF] px-2 text-[#070808]"
                  style={{ width: `${poolPct}%` }}
                >
                  {ui.t("launch.size.pool", {
                    v: ui.f.usd(toNum(plan.liquidity)),
                  })}
                </span>
              </div>
              <p className="mt-2 text-sm leading-6">
                {ui.t("launch.size.result", {
                  tokens: ui.f.shares(toNum(plan.creatorShares)),
                  ticker: ticker || ui.t("create.shares"),
                  price: ui.f.price(plan.launchNav),
                })}{" "}
                {Math.abs(plan.premium) <= 0.001 ? (
                  <span className={ACCENT_TEXT}>
                    {ui.t("launch.size.matched")}
                  </span>
                ) : (
                  <span className="text-[#F0B90B]">
                    {ui.t("chip.premium", { value: ui.f.pct(plan.premium) })}
                  </span>
                )}
              </p>
              <p className="mt-1 text-xs leading-5 text-[#7C827C]">
                {ui.t("launch.size.slippageNote", {
                  max: ui.f.usd(toNum(plan.total)),
                  pct: `${form.slippage}%`,
                })}
              </p>
              <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    id="fusion-create-nav"
                    label={ui.t("create.nav")}
                    hint={ui.t("create.navHint")}
                    suffix={ui.t("unit.usd")}
                    value={form.nav}
                    onChange={(nav) =>
                      set({ nav, ...sizeFields(total, poolPct, nav) })
                    }
                  />
                  <Field
                    id="fusion-create-seed"
                    label={ui.t("create.seed")}
                    hint={ui.t("create.seedHint", {
                      max: ui.f.shares(toNum(snap.factory.maxSupply)),
                    })}
                    value={form.seed}
                    onChange={(seed) => set({ seed })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-pool-shares"
                    label={ui.t("create.poolShares")}
                    hint={ui.t("create.poolSharesHint")}
                    value={form.poolShares}
                    onChange={(poolShares) => set({ poolShares })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-pool-usd"
                    label={ui.t("create.poolUsd")}
                    hint={ui.t("create.poolUsdHint", {
                      min: ui.f.usd(toNum(snap.factory.minimumLiquidity)),
                    })}
                    suffix={ui.t("unit.usd")}
                    value={form.poolUsd}
                    onChange={(poolUsd) => set({ poolUsd })}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[#9BA19A]">
                    {ui.t("trade.slippage")}
                  </span>
                  <ChipRow
                    label={ui.t("trade.slippage")}
                    value={form.slippage}
                    options={["0.5", "1", "2"]}
                    onChange={(slippage) => set({ slippage })}
                    format={(s) => `${s}%`}
                  />
                </div>
                <div>
                  <p className="text-xs font-semibold text-[#9BA19A]">
                    {ui.t("create.purchase")}
                  </p>
                  <ul className="mt-1 divide-y divide-white/[0.06]">
                    {plan.legs.map((leg) => (
                      <li
                        key={leg.asset}
                        className="flex items-center justify-between gap-3 py-1.5 text-sm"
                      >
                        <span className="min-w-0 break-words font-semibold">
                          {isUsd(snap, leg.asset)
                            ? ui.t("unit.usd")
                            : assetName(ui, snap.assets[low(leg.asset)])}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-[#9BA19A]">
                          {ui.f.qty(toNum(leg.amount))} ·{" "}
                          {leg.usd === null ? "—" : ui.f.usd(toNum(leg.usd))}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <dl className="mt-1 text-sm">
                    <Row
                      label={ui.t("create.impact")}
                      value={ui.f.pct(Math.max(0, plan.impact), false)}
                      valueClass={
                        plan.impact > 0.02 ? "text-[#F0B90B]" : undefined
                      }
                    />
                  </dl>
                </div>
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 2 && plan ? (
          <Section>
            <div id="launch-fees">
              {secTitle(
                4,
                "fees",
                !preset ? (
                  <Chip tone="muted">{ui.t("launch.fees.custom")}</Chip>
                ) : undefined,
              )}
              <div className="mt-3 grid gap-2 sm:grid-cols-3">
                {(Object.keys(FEE_PRESETS) as FeePreset[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={preset === id}
                    onClick={() => set(FEE_PRESETS[id])}
                    className={cx(
                      "border border-white/15 p-3 text-left hover:border-white/30",
                      R_CTRL,
                    )}
                  >
                    <span className="block text-sm font-bold">
                      {ui.t(`launch.fees.preset.${id}`)}
                    </span>
                    <span className="mt-0.5 block text-xs leading-5 opacity-80">
                      {ui.t(`launch.fees.preset.${id}.desc`)}
                    </span>
                  </button>
                ))}
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center">
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("create.buyTax")}
                </span>
                <ChipRow
                  label={ui.t("create.buyTax")}
                  value={
                    TAX_CHIPS.find(
                      (c) => pctToBps(c) === pctToBps(form.buyTax),
                    ) ?? null
                  }
                  options={TAX_CHIPS}
                  onChange={(buyTax) => set({ buyTax })}
                  format={(c) => `${c}%`}
                />
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("create.sellTax")}
                </span>
                <ChipRow
                  label={ui.t("create.sellTax")}
                  value={
                    TAX_CHIPS.find(
                      (c) => pctToBps(c) === pctToBps(form.sellTax),
                    ) ?? null
                  }
                  options={TAX_CHIPS}
                  onChange={(sellTax) => set({ sellTax })}
                  format={(c) => `${c}%`}
                />
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("launch.fees.for")}
                </span>
                <ChipRow
                  label={ui.t("create.taxDays")}
                  value={
                    TAX_DAY_CHIPS.find((c) => c === form.taxDays.trim()) ?? null
                  }
                  options={TAX_DAY_CHIPS}
                  onChange={(taxDays) => set({ taxDays })}
                  format={(d) => ui.t("launch.fees.days", { n: d })}
                />
              </div>
              <p className="mt-1 text-xs leading-5 text-[#7C827C]">
                {ui.t("create.taxHint")} · {ui.t("create.taxDaysHint")}
              </p>
              <p className="mt-4 text-sm font-semibold">
                {ui.t("create.splitTitle")}
              </p>
              <FillSplit
                ui={ui}
                rows={FEE_KEYS.map((key) => ({
                  id: key,
                  label: ui.t(`split.${key}`),
                  swatch: SPLIT_COLORS[key],
                }))}
                values={feeValues}
                onChange={(values) =>
                  set(
                    Object.fromEntries(
                      FEE_KEYS.map((key, i) => [key, bpsText(values[i])]),
                    ) as Partial<CreateForm>,
                  )
                }
                fillerLabel={ui.t("split.creator")}
                fillerHint={ui.t("launch.fees.creatorHint")}
              />
              <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    id="fusion-create-buy-tax"
                    label={ui.t("create.buyTax")}
                    suffix="%"
                    value={form.buyTax}
                    onChange={(buyTax) => set({ buyTax })}
                  />
                  <Field
                    id="fusion-create-sell-tax"
                    label={ui.t("create.sellTax")}
                    suffix="%"
                    value={form.sellTax}
                    onChange={(sellTax) => set({ sellTax })}
                  />
                  <Field
                    id="fusion-create-tax-days"
                    label={ui.t("create.taxDays")}
                    hint={ui.t("create.taxDaysHint")}
                    suffix={ui.t("unit.daysShort")}
                    value={form.taxDays}
                    onChange={(taxDays) => set({ taxDays })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-anti-farmer"
                    label={ui.t("create.antiFarmer")}
                    hint={ui.t("create.antiFarmerHint")}
                    suffix={ui.t("unit.minutesShort")}
                    value={form.antiFarmerMinutes}
                    onChange={(antiFarmerMinutes) => set({ antiFarmerMinutes })}
                    inputMode="numeric"
                  />
                  {pctToBps(form.dividends) > 0 ? (
                    <Field
                      id="fusion-create-min-hold"
                      label={ui.t("create.minHold")}
                      suffix="%"
                      value={form.minHold}
                      onChange={(minHold) => set({ minHold })}
                      hint={ui.t("create.minHoldHint", {
                        shares: ui.f.shares(toNum(plan.minHoldShares)),
                        value: ui.f.usd(
                          toNum(plan.minHoldShares) * plan.launchNav,
                        ),
                        pct: ui.f.pct(
                          plan.seedShares > 0n
                            ? toNum(plan.minHoldShares) / toNum(plan.seedShares)
                            : 0,
                          false,
                        ),
                      })}
                    />
                  ) : null}
                  {pctToBps(form.acc) + pctToBps(form.ret) > 0 ? (
                    <Field
                      id="fusion-create-min-strategy"
                      label={ui.t("create.minStrategy")}
                      hint={ui.t("create.minStrategyHint")}
                      suffix={ui.t("unit.usd")}
                      value={form.minStrategy}
                      onChange={(minStrategy) => set({ minStrategy })}
                    />
                  ) : null}
                </div>
                {pctToBps(form.dividends) > 0 ? (
                  <p className="text-xs leading-5 text-[#7C827C]">
                    {ui.t("create.rewardTokenNote")}
                  </p>
                ) : null}
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 3 ? (
          <Section className="space-y-4">
            <div id="launch-summary" className="space-y-4">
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
                    <span className="font-mono text-sm text-[#9BA19A]">
                      {form.symbol.trim() || "—"}
                    </span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => goSection("weights")}
                className="block w-full text-left"
              >
                <SplitBar
                  parts={[
                    ...form.picks.map((item, i) => ({
                      bps: pctToBps(item.weight),
                      className: SHADES[i % SHADES.length],
                    })),
                    {
                      bps: Math.max(
                        0,
                        10_000 - pickValues.reduce((s, v) => s + v, 0),
                      ),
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
                        .join(" · ") +
                      (form.picks.length > 4
                        ? ` · +${form.picks.length - 4}`
                        : "")
                    : ui.t("launch.weights.empty")}
                </span>
              </button>
              {indexMode && ctx.indexClient && ctx.indexSigner && ctx.indexSession ? (
                <OriginalIndexLaunchReview client={ctx.indexClient} form={form} total={total}
                  account={wallet.address} wrongNetwork={wallet.isWrongNetwork}
                  signer={ctx.indexSigner} session={ctx.indexSession} onAction={setLiveLaunch} addLocalNetwork={wallet.addLocalNetwork} localWalletRpc={wallet.localWalletRpc}
                  onConfirmed={onConfirmed} />
              ) : liveMode ? (live && ctx.liveBackend ? (
                <OriginalLaunchReview backend={ctx.liveBackend} snapshot={reviewSnapshot!} form={form}
                  assetSymbols={Object.fromEntries(Object.entries(snap.assets).map(([address, asset]) => [address.toLowerCase(), asset.symbol]))}
                  account={wallet.address} wrongNetwork={wallet.isWrongNetwork}
                  onAction={setLiveLaunch}
                  onConfirmed={onConfirmed} />
              ) : <Alert tone="warning">Live launch review is unavailable.</Alert>) : plan && <>
              <dl className="border-t border-white/[0.06] pt-2 text-sm">
                <Row
                  label={ui.t("launch.sum.youPay")}
                  value={ui.f.usd(toNum(plan.total))}
                  valueClass={ACCENT_TEXT}
                />
                <Row
                  label={ui.t("launch.sum.youGet")}
                  value={`${ui.f.shares(toNum(plan.creatorShares))} ${ticker}`}
                />
                <Row
                  label={ui.t("launch.sum.start")}
                  value={ui.f.price(plan.launchNav)}
                />
                <Row
                  label={ui.t("launch.sum.tax")}
                  value={ui.t("launch.sum.taxValue", {
                    buy: ui.f.bps(pctToBps(form.buyTax)),
                    sell: ui.f.bps(pctToBps(form.sellTax)),
                    days: form.taxDays,
                  })}
                />
              </dl>
              <button
                type="button"
                onClick={() => goSection("fees")}
                className="block w-full text-left"
              >
                <SplitBar
                  parts={[
                    ...FEE_KEYS.map((key, i) => ({
                      bps: feeValues[i],
                      className: SPLIT_COLORS[key],
                    })),
                    { bps: creatorBps, className: SPLIT_COLORS.creator },
                  ]}
                />
                <span className="mt-1.5 block text-xs text-[#9BA19A]">
                  {ui.t("create.reviewSplitValue", {
                    d: ui.f.bps(feeValues[0]),
                    lp: ui.f.bps(feeValues[1]),
                    a: ui.f.bps(feeValues[2]),
                    r: ui.f.bps(feeValues[3]),
                    c: ui.f.bps(creatorBps),
                  })}
                </span>
              </button>
              <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2 text-xs">
                <span className="text-[#9BA19A]">
                  {ui.t("launch.sum.address")}
                </span>
                {mining.state === "found" && mining.address ? (
                  <span className="font-mono">
                    {mining.address.slice(0, 6)}…
                    <span className={ACCENT_TEXT}>
                      {mining.address.slice(-4)}
                    </span>{" "}
                    <Check
                      aria-hidden="true"
                      className={cx("inline h-3.5 w-3.5", ACCENT_TEXT)}
                    />
                  </span>
                ) : null}
                {mining.state === "mining" ? (
                  <span className="font-mono text-[#9BA19A]">
                    {ui.t("create.mining", { n: ui.f.int(mining.tried) })}
                  </span>
                ) : null}
                {mining.state === "unavailable" || mining.state === "idle" ? (
                  <span className="flex items-center gap-2">
                    <span className="text-[#F0B90B]">
                      {ui.t(
                        mining.state === "unavailable"
                          ? "launch.sum.addressUnavailable"
                          : "launch.sum.addressIdle",
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => void startMining()}
                      className="font-semibold underline"
                    >
                      {ui.t("launch.sum.retry")}
                    </button>
                  </span>
                ) : null}
              </div>
              {plan.errors.length ? (
                <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
                  <p className="text-xs font-semibold text-[#F0B90B]">
                    {ui.t("launch.sum.fix", { n: plan.errors.length })}
                  </p>
                  <ul className="space-y-1">
                    {errorsBySection.map((item) => (
                      <li key={item.code}>
                        <button
                          type="button"
                          onClick={() => goSection(item.section)}
                          className="flex w-full items-start gap-2 text-left text-xs leading-5 text-[#D4D4D4] hover:text-white"
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#F0B90B]"
                          />
                          {ui.t(item.code)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p
                  className={cx(
                    "border-t border-white/[0.06] pt-2 text-xs font-semibold",
                    ACCENT_TEXT,
                  )}
                >
                  {ui.t("launch.sum.ready")}
                </p>
              )}
              {plan.warnings.length ? (
                <Issues ui={ui} codes={plan.warnings} tone="warning" />
              ) : null}
              {ready ? (
                <TxButton
                  data-fusion-mega=""
                  state={tx.state}
                  idleLabel={launchLabel}
                  className="h-auto min-h-[56px] w-full whitespace-normal py-2 text-base font-black"
                  disabled={launchDisabled}
                  onClick={launch}
                >
                  {txLabel(ui, tx.state, launchLabel)}
                </TxButton>
              ) : null}
              </>}
            </div>
          </Section>
        ) : null}
      </div>

      <div
        data-fusion-split=""
        className="flex flex-wrap items-center gap-3 border-t border-white/[0.08] p-4"
      >
        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-3">
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => (stage > 0 ? goStage(stage - 1) : onBack())}
            aria-label={ui.t("launch.backTo", {
              name: stage > 0 ? stepNames[stage - 1] : ui.t("launch.back"),
            })}
            className="min-h-[52px] px-4"
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
            {ui.t("common.back")}
            <span className="hidden font-semibold normal-case tracking-normal text-[#9BA19A] sm:inline">
              · {stage > 0 ? stepNames[stage - 1] : ui.t("launch.back")}
            </span>
          </Button>
          {confirmReset ? null : (
            <button
              type="button"
              data-fusion-btn="quiet"
              data-fusion-tone="danger"
              onClick={() => setConfirmReset(true)}
              aria-label={ui.t("launch.startOver")}
              className={QUIET_BTN}
            >
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {ui.t("launch.startOver")}
              </span>
            </button>
          )}
          {draftState === "session" ? (
            <span
              role="status"
              className="w-full text-xs font-semibold text-[#F0B90B] sm:w-auto"
            >
              {ui.t("launch.draftSession")}
            </span>
          ) : null}
        </div>
        {confirmReset ? (
          <span
            role="group"
            aria-label={ui.t("launch.startOverConfirm")}
            className="order-last flex w-full flex-wrap items-center border border-[#F6465D]/40 bg-[#F6465D]/10 sm:order-none sm:w-auto"
          >
            <span className="px-2.5 text-[13px] font-semibold text-white">
              {ui.t("launch.startOverConfirm")}
            </span>
            <button
              type="button"
              data-fusion-btn="quiet"
              data-fusion-tone="danger"
              onClick={() => {
                setConfirmReset(false);
                startOver();
                goStage(0);
              }}
              className={cx(QUIET_BTN, "!text-[#FF9AA6]")}
            >
              {ui.t("launch.startOverYes")}
            </button>
            <button
              type="button"
              data-fusion-btn="quiet"
              onClick={() => setConfirmReset(false)}
              className={QUIET_BTN}
            >
              {ui.t("common.cancel")}
            </button>
          </span>
        ) : null}
        {stage < LAUNCH_STEPS.length - 1 ? (
          <button
            type="button"
            data-fusion-mega=""
            aria-label={ui.t("launch.nextStep", { name: stepNames[stage + 1] })}
            onClick={() => goStage(stage + 1)}
            disabled={stage >= 1 && !basketRoutesReady}
            className="flex min-h-[52px] items-center gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-5 text-base font-black uppercase tracking-tight text-[#070808] sm:text-lg"
          >
            <span className="sm:hidden">{ui.t("common.next")}</span>
            <span className="hidden sm:inline">
              {ui.t("launch.nextStep", { name: stepNames[stage + 1] })}
            </span>
            <ChevronRight aria-hidden="true" className="h-5 w-5" />
          </button>
        ) : null}
        {stage === LAUNCH_STEPS.length - 1 && !ready ? (
          <button
            type="button"
            data-fusion-mega=""
            aria-label={launchLabel}
            onClick={launch}
            className="flex min-h-[52px] items-center gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-5 text-base font-black uppercase tracking-tight text-[#070808] sm:text-lg"
          >
            <Wallet aria-hidden="true" className="h-5 w-5" />
            {launchLabel}
          </button>
        ) : null}
        {liveMode && ready && liveLaunch && stage === LAUNCH_STEPS.length - 1 ? (
          <button
            type="button"
            data-fusion-mega=""
            onClick={liveLaunch.run}
            disabled={liveLaunch.disabled || (!liveLaunch.statusOnly && !basketRoutesReady)}
            aria-busy={liveLaunch.busy || undefined}
            className="flex min-h-[52px] items-center gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-5 text-base font-black uppercase tracking-tight text-[#070808] disabled:cursor-not-allowed disabled:opacity-50 sm:text-lg"
          >
            <Rocket aria-hidden="true" className="h-5 w-5" />
            {liveLaunch.statusOnly
              ? ui.t(liveLaunch.busy ? "create.checkingLaunch" : "create.checkLaunch")
              : liveLaunch.busy ? "Launching…" : "Launch portfolio"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
