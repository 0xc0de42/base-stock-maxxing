import {
  decodeNestedResult,
  err,
  nestedActionSchema,
  nestedCatalogRequestSchema,
  none,
  some,
  type NestedCatalogRequest,
  type NestedSimulationError,
} from "@fusion/catalog-contracts";
import {
  childAnswers,
  maxChildChecks,
  reviewDigest,
  type ChildAnswers,
  type ReviewPayload,
} from "../../../packages/catalog-contracts/src/nested-review.js";
import type { FusionCollection } from "../assets/fusion.js";
import { catalogPage, tvl } from "../assets/nestedPage.js";
import { indexedBaskets } from "./baskets.js";
import type { CatalogContext, IndexedContext } from "./features.js";
import { currentReviewBlock, requestReview } from "./review.js";

const invalid = { status: 400, body: { code: "INVALID_QUERY" } };
const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };
const stale = { status: 409, body: { code: "STALE_CURSOR" } };
const failure = (code: NestedSimulationError["code"]) => ({ status: 200, body: err({ code }) });
type Admissions = Map<string, ChildAnswers["answers"][number]["admission"]>;
type ChildPayload = Extract<ReviewPayload, { kind: "child" }>;

async function simulate(ctx: IndexedContext, input: unknown) {
  const parsed = nestedActionSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const action = parsed.data;
  if (action.blockHash !== ctx.blockHash) return failure("STALE_HASH");
  const result = await requestReview(ctx, { kind: "basket", action });
  if (ctx.store.signal.aborted) return failure("CANCELLED");
  if (result.kind === "error") {
    if (result.error.code === "REVIEW_BUSY") return failure("BUSY");
    if (result.error.code === "READ_TIMEOUT") return failure("TIMEOUT");
    if (result.error.code === "STALE_BATCH") return failure("STALE_HASH");
    return unavailable;
  }
  const body = decodeNestedResult(action, result.value.result);
  if (body.kind === "ok") {
    const target = action.kind === "create" ? ctx.fork.factory : action.vault.toLowerCase();
    if (body.value.factory.toLowerCase() !== ctx.fork.factory || body.value.target.toLowerCase() !== target)
      return failure("WRONG_FACTORY");
    const current = await currentReviewBlock(ctx);
    if (current.kind === "error" || !current.value || result.value.expiresAt <= Date.now())
      return failure("STALE_HASH");
  }
  return { status: 200, body };
}

interface Snapshot {
  key: string;
  expires: number;
  collection: FusionCollection;
  admissions: Admissions;
  tokens: Set<string>;
}

// Preserve the ranking on continuation even if a subsequent sample fills
// missing prices. An expired or replaced snapshot requires a fresh first page.
const pages = new WeakMap<IndexedContext["store"]["pool"], Snapshot>();

async function admissionsFor(ctx: IndexedContext, request: NestedCatalogRequest, snapshot: Snapshot) {
  const { rows } = snapshot.collection;
  const selected = request.selected.map((address) => address.toLowerCase());
  const registered = new Set(rows.map((row) => row.identity.address.toLowerCase()));
  // indexedBaskets proves the whole registry before returning. An
  // unpriced portfolio cannot change a selected stock into a child.
  for (const address of selected) if (!registered.has(address)) snapshot.tokens.add(address);
  const needle = request.search.trim().toLowerCase();
  const priority: ChildPayload["candidates"] = [],
    matches: ChildPayload["candidates"] = [];
  for (const row of rows) {
    const child = row.identity.address.toLowerCase();
    const ext = row.extension;
    if (
      ext.kind !== "fusion" ||
      ext.factory?.toLowerCase() !== ctx.fork.factory ||
      ext.basket?.composition !== "standard"
    )
      continue;
    const chosen = selected.includes(child);
    const count = selected.length + Number(!chosen);
    const match = needle.startsWith("0x")
      ? child === needle
      : [row.metadata.name, row.metadata.symbol].some((value) => value.toLowerCase().includes(needle));
    if (!chosen && (!match || count > 10)) continue;
    snapshot.admissions.set(child, "unknown");
    if (ext.basket.supply.kind === "none") continue;
    const backing = tvl(row);
    (chosen ? priority : matches).push({ child, count, backing: backing < 0n ? none() : some(String(backing)) });
  }
  const candidates = [...priority, ...matches].slice(0, maxChildChecks);
  if (!candidates.length) return;
  const draftDigest = await reviewDigest([ctx.fork.factory, request.draftKey, ...selected]);
  const reviewed = await requestReview(ctx, { kind: "child", draftDigest, selected, candidates });
  if (reviewed.kind === "error") return;
  const reply = childAnswers.safeParse(reviewed.value.result);
  if (!reply.success || reply.data.draftDigest !== draftDigest || reply.data.answers.length !== candidates.length)
    return;
  if (reply.data.answers.some(({ child, count }, i) => candidates[i].child !== child || candidates[i].count !== count))
    return;
  snapshot.expires = Math.min(snapshot.expires, reviewed.value.expiresAt);
  for (const { child, admission } of reply.data.answers) snapshot.admissions.set(child, admission);
}

async function catalog(ctx: CatalogContext, input: unknown) {
  const parsed = nestedCatalogRequestSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const q = parsed.data;
  if (q.factory.toLowerCase() !== ctx.fork.factory) return unavailable;
  if (q.block && (q.block.hash !== ctx.blockHash || q.block.number !== String(ctx.blockNumber))) return stale;
  const { store } = ctx;
  const key = JSON.stringify([
    store.scopeId,
    store.generationId,
    ctx.manifestHash,
    ctx.blockHash,
    { ...q, offset: 0, block: undefined },
  ]);
  let snapshot = pages.get(store.pool);
  if (!q.offset) {
    const read = await indexedBaskets({ ...ctx, store: ctx.catalog });
    if (read.kind === "error") return unavailable;
    const collection = read.value;
    if (collection.checkpoint?.hash !== ctx.blockHash || collection.checkpoint.number !== ctx.blockNumber) return stale;
    snapshot = { key, collection, expires: Date.now() + 40_000, admissions: new Map(), tokens: new Set() };
    if (q.kind === "picker") await admissionsFor(ctx, q, snapshot);
  }
  if (!snapshot || snapshot.key !== key || snapshot.expires <= Date.now()) return stale;
  const current = await currentReviewBlock(ctx);
  if (current.kind === "error") return unavailable;
  if (!current.value || snapshot.expires <= Date.now()) return stale;
  pages.set(store.pool, snapshot);
  return catalogPage(q, snapshot.collection, snapshot.admissions, snapshot.tokens);
}

export async function indexedNested(
  ctx: CatalogContext,
  operation: "catalog" | "simulate",
  input: unknown,
): Promise<{ status: number; body: unknown }> {
  if (ctx.store.signal.aborted) return unavailable;
  return operation === "catalog" ? catalog(ctx, input) : simulate(ctx, input);
}
