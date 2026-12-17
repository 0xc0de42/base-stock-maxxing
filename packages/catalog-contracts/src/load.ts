import { z } from "zod";
import { assetRowSchema, assetSourceSchema } from "./asset.js";
import { chainIdSchema, optionSchema, timestampSchema } from "./primitives.js";
import { decode } from "./decode.js";

export const ASSET_CONTRACT_VERSION = 1 as const;
export const ASSET_PAGE_SIZE = 50 as const;
export const ASSET_BUFFER_PAGES = 3 as const;
export const assetSortSchema = z.enum(["interleaved-discovery", "newest", "name", "provider-trending"]);
export const assetLoadQuerySchema = z.strictObject({ view: z.enum(["discover", "picker"]),
  // The configured deployment resolves execution/fork context server-side.
  scope: z.strictObject({ chainId: chainIdSchema, deploymentId: z.string().min(1).max(128) }),
  filters: z.strictObject({ composition: z.enum(["all", "standard", "nested"]).optional(), search: z.string().max(200), sources: z.array(assetSourceSchema).min(1).max(3).refine(v => new Set(v).size === v.length, "Duplicate sources") }),
  sort: assetSortSchema,
});
const cursorSchema = z.string().min(1).max(4096);
const snapshotIdSchema = z.string().min(1).max(128);
export const assetLoadRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("initial"), query: assetLoadQuerySchema }),
  z.strictObject({ kind: z.literal("refresh"), query: assetLoadQuerySchema }),
  z.strictObject({ kind: z.literal("continue"), snapshotId: snapshotIdSchema, cursor: cursorSchema }),
]);
export const assetSourceHealthSchema = z.strictObject({ source: assetSourceSchema,
  status: z.enum(["healthy", "stale", "unavailable"]),
  reason: optionSchema(z.enum(["upstream-failure", "invalid-data", "integration-missing", "rate-limited"])),
  fetchedAtMs: optionSchema(timestampSchema),
  enumeration: z.enum(["complete", "partial", "unknown"]),
  refresh: z.enum(["idle", "refreshing"]),
});
export const assetLoadPageSchema = z.strictObject({ index: z.number().int().nonnegative(), cursor: cursorSchema, rows: z.array(assetRowSchema).max(ASSET_PAGE_SIZE) });
const assetLoadEnvelope = z.strictObject({ version: z.literal(ASSET_CONTRACT_VERSION), query: assetLoadQuerySchema,
  snapshotId: snapshotIdSchema, dataRevision: z.string().min(1).max(128), createdAtMs: timestampSchema, expiresAtMs: timestampSchema,
  policy: z.strictObject({ pageSize: z.literal(ASSET_PAGE_SIZE), bufferPages: z.literal(ASSET_BUFFER_PAGES) }),
  pages: z.array(assetLoadPageSchema).min(1).max(ASSET_BUFFER_PAGES), nextCursor: optionSchema(cursorSchema), exhausted: z.boolean(),
  total: optionSchema(z.number().int().nonnegative()),
  capabilities: z.strictObject({ supportedSorts: z.array(assetSortSchema).min(1), vaultColumns: z.boolean() }),
  sources: z.array(assetSourceHealthSchema).min(1).max(3),
});
/** Both transport versions validate the same page semantics once rows are resolved. */
export function validateAssetPageChain(value: Omit<z.infer<typeof assetLoadEnvelope>, "version" | "policy">, issue: (message: string) => void) {
  if (value.expiresAtMs <= value.createdAtMs) issue("Snapshot expiry must follow creation");
  if (value.exhausted !== (value.nextCursor.kind === "none")) issue("Exhaustion and next cursor disagree");
  if (value.capabilities.vaultColumns !== (value.query.view === "discover")) issue("Only Discover has vault columns");
  if (!value.capabilities.supportedSorts.includes(value.query.sort)) issue("Accepted sort must be supported");
  if (new Set(value.sources.map(s => s.source)).size !== value.sources.length || value.sources.length !== value.query.filters.sources.length || value.sources.some(s => !value.query.filters.sources.includes(s.source))) issue("Health must cover each requested source once");
  const identities = new Set<string>();
  const cursors = new Set<string>();
  for (const [index, page] of value.pages.entries()) {
    if (cursors.has(page.cursor)) issue("Page cursors must be unique");
    cursors.add(page.cursor);
    const previous = value.pages[index - 1];
    if (previous && page.index !== previous.index + 1) issue("Pages must be consecutive and ordered");
    if ((index < value.pages.length - 1 || !value.exhausted) && page.rows.length !== ASSET_PAGE_SIZE) issue("Only exhausted final page may be short");
    for (const row of page.rows) {
      const key = `${row.identity.chainId}:${row.identity.address.toLowerCase()}`;
      if (identities.has(key)) issue("Duplicate asset identity");
      identities.add(key);
      if (!row.provenance.some(source => value.query.filters.sources.includes(source))) issue("Asset provenance must intersect requested sources");
      if (row.identity.chainId !== value.query.scope.chainId || row.capabilities.deploymentId !== value.query.scope.deploymentId) issue("Asset deployment scope mismatch");
      if (value.query.view === "discover" && row.classification !== "fusion-portfolio") issue("Discover only contains verified Fusion identities");
    }
  }
}
export const assetLoadResponseSchema = assetLoadEnvelope.superRefine((value, ctx) =>
  validateAssetPageChain(value, message => ctx.addIssue({ code: "custom", message })));
export const assetLoadErrorSchema = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("INVALID_QUERY") }),
  z.strictObject({ code: z.literal("UNSUPPORTED_DEPLOYMENT") }),
  z.strictObject({ code: z.literal("UNSUPPORTED_SORT") }),
  z.strictObject({ code: z.literal("STALE_CURSOR") }),
  z.strictObject({ code: z.literal("ASSETS_UNAVAILABLE"), sources: z.array(assetSourceHealthSchema).min(1) }),
]);
export const assetLoadHttpResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(200), body: assetLoadResponseSchema }),
  z.strictObject({ status: z.literal(400), body: z.union([assetLoadErrorSchema.options[0], assetLoadErrorSchema.options[1], assetLoadErrorSchema.options[2]]) }),
  z.strictObject({ status: z.literal(409), body: assetLoadErrorSchema.options[3] }),
  z.strictObject({ status: z.literal(503), body: assetLoadErrorSchema.options[4] }),
]);
export const decodeAssetLoadRequest = (input: unknown) => decode(assetLoadRequestSchema, input);
export const decodeAssetLoadResponse = (input: unknown) => decode(assetLoadResponseSchema, input);
export const decodeAssetLoadHttpResponse = (input: unknown) => decode(assetLoadHttpResponseSchema, input);
export const decodeAssetRow = (input: unknown) => decode(assetRowSchema, input);
export type AssetLoadQuery = z.infer<typeof assetLoadQuerySchema>;
export type AssetLoadRequest = z.infer<typeof assetLoadRequestSchema>;
export type AssetLoadResponse = z.infer<typeof assetLoadResponseSchema>;
export type AssetLoadPage = z.infer<typeof assetLoadPageSchema>;
export type AssetSourceHealth = z.infer<typeof assetSourceHealthSchema>;
export type AssetLoadError = z.infer<typeof assetLoadErrorSchema>;
export type AssetLoadHttpResponse = z.infer<typeof assetLoadHttpResponseSchema>;
