import { assetSourceSchema } from "@fusion/catalog-contracts";
import type { Address, AssetInfo, CreateForm } from "../core";
import { parseFeeMix } from "../index/feeMechanisms";
import { readFusionStorage } from "../shell/storage";

export const LAUNCH_DRAFT = "fusion.launch.draft.v1";

export interface LaunchDraft {
  /** A versioned storage key can supply this for drafts saved without a payload tag. */
  executionVersion?: number;
  selectedAssets?: Record<string, AssetInfo>;
  form: CreateForm;
  total: string;
  poolPct: number;
  symbolEdited: boolean;
}

function writeDraft(key: string, draft: LaunchDraft): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function persistLaunchDraft(key: string, draft: LaunchDraft): "saved" | "session" {
  if (writeDraft(key, draft)) return "saved";
  // A local image can be the only source for the identity URI and launch
  // salt. For V6, only cached labels can be dropped without changing intent.
  const strategy = key.endsWith(":vault-v6");
  const compact = strategy
    ? { ...draft, selectedAssets: undefined }
    : { ...draft, form: { ...draft.form, imagePreview: "" } };
  if (writeDraft(key, compact)) return "saved";
  // Avoid restoring a previous revision of this draft as the signed one.
  if (strategy && draft.form.draftId && readLaunchDraft(key)?.form.draftId === draft.form.draftId) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      return "session";
    }
  }
  return "session";
}

type StoredDraft = Partial<Omit<LaunchDraft, "form">> & { form: Partial<CreateForm> };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const address = (value: unknown): value is Address => typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);

// Labels keep the draft readable until the current catalog resolves each address.
// Never restore old provenance, registry bindings, routes or transaction capability.
function savedLabel(asset: Address, cached: unknown): AssetInfo {
  const fallback: AssetInfo = { address: asset, symbol: asset, nameKey: "", group: "graduate", pool: null };
  if (
    !record(cached) ||
    !address(cached.address) ||
    cached.address.toLowerCase() !== asset.toLowerCase() ||
    typeof cached.symbol !== "string" ||
    !cached.symbol ||
    cached.symbol.length > 80 ||
    (cached.launchVenue !== undefined && cached.launchVenue !== "clanker") ||
    (cached.sources !== undefined &&
      (!Array.isArray(cached.sources) ||
        cached.sources.some((source) => source !== "operator" && !assetSourceSchema.safeParse(source).success)))
  )
    return fallback;
  return {
    ...fallback,
    symbol: cached.symbol,
    ...(typeof cached.name === "string" && { name: cached.name }),
    ...(typeof cached.logoURI === "string" && { logoURI: cached.logoURI }),
    ...(cached.group === "stock" && { group: "stock", category: "stock" }),
  };
}

export function restoreLaunchDraft(value: unknown, executionVersion?: number): StoredDraft | null {
  if (!record(value) || !record(value.form) || !Array.isArray(value.form.picks)) return null;
  const picks: CreateForm["picks"] = [];
  const selectedAssets: Record<string, AssetInfo> = {};
  for (const pick of value.form.picks) {
    if (!record(pick) || !address(pick.asset) || typeof pick.weight !== "string") return null;
    const key = pick.asset.toLowerCase();
    picks.push({ asset: pick.asset, weight: pick.weight });
    selectedAssets[key] = savedLabel(pick.asset, record(value.selectedAssets) ? value.selectedAssets[key] : undefined);
  }
  const form: Partial<CreateForm> = { picks };
  if (
    typeof value.form.draftId === "string" &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value.form.draftId)
  )
    form.draftId = value.form.draftId;
  for (const field of [
    "name",
    "symbol",
    "description",
    "image",
    "imagePreview",
    "website",
    "twitter",
    "telegram",
    "github",
    "youtube",
    "debox",
    "nav",
    "seed",
    "poolShares",
    "poolUsd",
    "slippage",
    "buyTax",
    "sellTax",
    "taxDays",
    "antiFarmerMinutes",
    "dividends",
    "lp",
    "acc",
    "ret",
    "minHold",
    "minStrategy",
    "creatorShares",
  ] as const) {
    if (typeof value.form[field] === "string") form[field] = value.form[field];
  }
  if (typeof value.form.antiSnipe === "boolean") form.antiSnipe = value.form.antiSnipe;
  // The wizard merges this result over defaults. An explicit empty mix keeps an
  // incompatible or malformed selection unassigned until the user reviews it.
  const savedVersion = value.executionVersion === undefined ? 5 : value.executionVersion;
  const targetVersion = executionVersion ?? 5;
  if (executionVersion === 5 || executionVersion === 6 || value.form.feeMix !== undefined || savedVersion === 6) {
    form.feeMix = savedVersion === targetVersion ? (parseFeeMix(value.form.feeMix, targetVersion) ?? []) : [];
  }
  if (targetVersion === 6) {
    form.buyTax ??= "";
    form.sellTax ??= "";
  }
  if (value.form.dividendToken === "usd" || value.form.dividendToken === "self")
    form.dividendToken = value.form.dividendToken;
  return {
    form,
    selectedAssets,
    ...(value.executionVersion === targetVersion && { executionVersion: targetVersion }),
    ...(typeof value.total === "string" && { total: value.total }),
    ...(typeof value.poolPct === "number" && Number.isFinite(value.poolPct) && { poolPct: value.poolPct }),
    ...(typeof value.symbolEdited === "boolean" && { symbolEdited: value.symbolEdited }),
  };
}

export function readLaunchDraft(key: string, executionVersion?: number): StoredDraft | null {
  const suffix = /:vault-v(\d+)$/.exec(key);
  const keyVersion = suffix ? Number(suffix[1]) : undefined;
  if (executionVersion !== undefined && keyVersion !== undefined && executionVersion !== keyVersion) return null;
  let saved: unknown;
  try {
    const raw = readFusionStorage(key);
    if (!raw) return null;
    saved = JSON.parse(raw);
  } catch {
    return null;
  }
  // A conflicting payload version must survive this merge so restoration rejects its mix.
  const draft = keyVersion !== undefined && record(saved) ? { executionVersion: keyVersion, ...saved } : saved;
  return restoreLaunchDraft(draft, executionVersion ?? keyVersion);
}
