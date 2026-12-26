import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { LINK_KEYS, type Address, type LinkKey } from "../core";
import type { AmountChoice, CombinedDraft, FeeChoice, ImageChoice } from "./types";

/** Combined drafts use their own key. Legacy `fusion.launch.draft.v1` drafts are never read or migrated:
 * their budgets, pool and tax settings have no combined meaning. */
const COMBINED_DRAFT_KEY = "fusion.launch.combined";
const COMBINED_DRAFT_VERSION = 1;
/** Selection limit for stored drafts. The policy decides the valid count; this only bounds untrusted input. */
const MAX_STORED_STOCKS = 32;

/** Display identity of a selected stock, kept so Selected rows render after reload. Never transaction authority. */
export interface StockLabel {
  address: Address;
  symbol: string;
  name: string;
  logoURI?: string;
}

type DraftReadError = { code: "MALFORMED" } | { code: "UNSUPPORTED_VERSION"; version: unknown };

export function combinedDraftKey(scope: string | undefined): string {
  return scope ? `${COMBINED_DRAFT_KEY}:${scope}` : COMBINED_DRAFT_KEY;
}

export function emptyCombinedDraft(): CombinedDraft {
  return {
    name: "",
    symbol: "",
    description: "",
    image: { kind: "none" },
    links: {},
    stocks: [],
    quote: none(),
    funding: { kind: "policy-default" },
    fee: { kind: "policy-default" },
    slippage: { kind: "policy-default" },
  };
}

/** Stored form: a version envelope. The image preview is optional so a quota failure can drop it. */
export function serializeCombinedDraft(
  draft: CombinedDraft,
  labels: Readonly<Record<string, StockLabel>>,
  options: { keepPreview: boolean },
): string {
  const image: ImageChoice =
    draft.image.kind === "published" && !options.keepPreview ? { ...draft.image, preview: "" } : draft.image;
  const kept = Object.fromEntries(
    draft.stocks.flatMap(({ address }) =>
      labels[address.toLowerCase()] ? [[address.toLowerCase(), labels[address.toLowerCase()]]] : [],
    ),
  );
  return JSON.stringify({ version: COMBINED_DRAFT_VERSION, draft: { ...draft, image }, labels: kept });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): Option<string> =>
  typeof value === "string" && value.length <= max ? some(value) : none();
const isAddress = (value: unknown): value is Address => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
const isBps = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 10_000;

function parseImage(value: unknown): Option<ImageChoice> {
  if (!isRecord(value)) return none();
  if (value.kind === "none") return some({ kind: "none" });
  if (value.kind === "url")
    return text(value.text, 2048).kind === "some" ? some({ kind: "url", text: value.text as string }) : none();
  if (
    value.kind === "published" &&
    typeof value.uri === "string" &&
    /^(https:\/\/|ipfs:\/\/)/.test(value.uri) &&
    typeof value.preview === "string"
  )
    return some({
      kind: "published",
      uri: value.uri,
      preview: value.preview.startsWith("data:image/") ? value.preview : "",
    });
  return none();
}

function parseAmount(value: unknown): Option<AmountChoice> {
  if (!isRecord(value)) return none();
  if (value.kind === "policy-default") return some({ kind: "policy-default" });
  return value.kind === "custom" && text(value.text, 64).kind === "some"
    ? some({ kind: "custom", text: value.text as string })
    : none();
}

function parseFee(value: unknown): Option<FeeChoice> {
  if (isRecord(value) && value.kind === "preset")
    return isBps(value.bps) ? some({ kind: "preset", bps: value.bps }) : none();
  return parseAmount(value);
}

function parseLinks(value: unknown): Option<Partial<Record<LinkKey, string>>> {
  if (!isRecord(value)) return none();
  const links: Partial<Record<LinkKey, string>> = {};
  for (const [key, link] of Object.entries(value)) {
    if (!(LINK_KEYS as readonly string[]).includes(key) || typeof link !== "string" || link.length > 512) return none();
    links[key as LinkKey] = link;
  }
  return some(links);
}

function parseQuote(value: unknown): Option<Option<Address>> {
  if (isRecord(value) && value.kind === "none") return some(none());
  return isRecord(value) && value.kind === "some" && isAddress(value.value) ? some(some(value.value)) : none();
}

/** Runtime validation of a stored draft. Anything unexpected is rejected as a whole rather than half-restored. */
export function parseCombinedDraft(raw: unknown): Result<CombinedDraft, DraftReadError> {
  if (!isRecord(raw)) return err({ code: "MALFORMED" });
  if (raw.version !== COMBINED_DRAFT_VERSION) return err({ code: "UNSUPPORTED_VERSION", version: raw.version });
  const draft = raw.draft;
  if (!isRecord(draft) || !Array.isArray(draft.stocks) || draft.stocks.length > MAX_STORED_STOCKS)
    return err({ code: "MALFORMED" });
  const name = text(draft.name, 64),
    symbol = text(draft.symbol, 32),
    description = text(draft.description, 2000);
  const image = parseImage(draft.image),
    links = parseLinks(draft.links),
    quote = parseQuote(draft.quote);
  const funding = parseAmount(draft.funding),
    fee = parseFee(draft.fee),
    slippage = parseAmount(draft.slippage);
  const stocks: Array<{ address: Address; weightBps: number }> = [];
  for (const item of draft.stocks) {
    if (
      !isRecord(item) ||
      !isAddress(item.address) ||
      !isBps(item.weightBps) ||
      stocks.some((stock) => stock.address.toLowerCase() === (item.address as string).toLowerCase())
    )
      return err({ code: "MALFORMED" });
    stocks.push({ address: item.address, weightBps: item.weightBps });
  }
  if (
    name.kind === "none" ||
    symbol.kind === "none" ||
    description.kind === "none" ||
    image.kind === "none" ||
    links.kind === "none" ||
    quote.kind === "none" ||
    funding.kind === "none" ||
    fee.kind === "none" ||
    slippage.kind === "none"
  )
    return err({ code: "MALFORMED" });
  return ok({
    name: name.value,
    symbol: symbol.value,
    description: description.value,
    image: image.value,
    links: links.value,
    stocks,
    quote: quote.value,
    funding: funding.value,
    fee: fee.value,
    slippage: slippage.value,
  });
}

/** Labels are display hints: an invalid entry is dropped on its own, and only selected stocks keep one. */
function parseStockLabels(raw: unknown, draft: CombinedDraft): Record<string, StockLabel> {
  const labels: Record<string, StockLabel> = {};
  const stored = isRecord(raw) && isRecord(raw.labels) ? raw.labels : {};
  for (const { address } of draft.stocks) {
    const label = stored[address.toLowerCase()];
    if (
      !isRecord(label) ||
      !isAddress(label.address) ||
      label.address.toLowerCase() !== address.toLowerCase() ||
      text(label.symbol, 32).kind === "none" ||
      text(label.name, 128).kind === "none"
    )
      continue;
    const logo =
      typeof label.logoURI === "string" && /^(https:\/\/|\/)/.test(label.logoURI) ? label.logoURI : undefined;
    labels[address.toLowerCase()] = {
      address,
      symbol: label.symbol as string,
      name: label.name as string,
      ...(logo ? { logoURI: logo } : {}),
    };
  }
  return labels;
}

type Restored = {
  draft: CombinedDraft;
  labels: Record<string, StockLabel>;
  restored: "none" | "restored" | "discarded";
};

/** Restores a stored draft, or a fresh one when nothing usable is stored. */
export function restoreCombinedDraft(stored: Option<string>): Restored {
  const fresh = (restored: Restored["restored"]): Restored => ({ draft: emptyCombinedDraft(), labels: {}, restored });
  if (stored.kind === "none") return fresh("none");
  let raw: unknown;
  try {
    raw = JSON.parse(stored.value); // expected: Invalid saved JSON means a discarded draft. Never log the draft text.
  } catch {
    return fresh("discarded");
  }
  const parsed = parseCombinedDraft(raw);
  return parsed.kind === "ok"
    ? { draft: parsed.value, labels: parseStockLabels(raw, parsed.value), restored: "restored" }
    : fresh("discarded");
}
