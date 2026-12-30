import { z } from "zod";
import { addressSchema, assetIdentitySchema, executionContextSchema, observationSchema, optionSchema, rawAmountSchema,
  sourceSchema, timestampSchema, uint256Schema, usdValueSchema, windowedChangeSchema, windowedUsdSchema } from "./primitives.js";

/** Provider window labels are claims, not verified complete historical intervals. */
export const reportedChangeSchema = observationSchema(z.strictObject({
  windowHours: z.union([z.literal(1), z.literal(4), z.literal(12), z.literal(24)]),
  amount: z.number().finite(), unit: z.literal("percentage-points"),
  coverage: z.enum(["partial", "unknown"]),
}));

export const catalogRowSchema = z.strictObject({
  identity: assetIdentitySchema,
  execution: executionContextSchema,
  name: z.string().min(1).max(256), symbol: z.string().min(1).max(64),
  logoUrl: optionSchema(z.url({ protocol: /^https?$/ })),
  provenance: z.array(sourceSchema).min(1),
  creator: optionSchema(addressSchema),
  launchedAtMs: optionSchema(timestampSchema),
  reportedChanges: z.array(reportedChangeSchema).max(4),
  price: observationSchema(usdValueSchema),
  volume: observationSchema(windowedUsdSchema),
  change: observationSchema(windowedChangeSchema),
  supply: observationSchema(rawAmountSchema),
  /** Provider-reported USD supply valuation, not circulating market capitalization. */
  supplyValueUsd: observationSchema(usdValueSchema),
}).superRefine((row, ctx) => {
  const windows = new Set<number>();
  for (const [index, change] of row.reportedChanges.entries()) {
    if (change.status !== "available" && change.status !== "stale") continue;
    if (windows.has(change.value.windowHours))
      ctx.addIssue({ code: "custom", path: ["reportedChanges", index], message: "Duplicate reported window" });
    windows.add(change.value.windowHours);
    if (!row.provenance.includes(change.context.source))
      ctx.addIssue({ code: "custom", path: ["reportedChanges", index], message: "Reported source must belong to row provenance" });
    if (change.value.coverage === "partial" && row.launchedAtMs.kind === "none")
      ctx.addIssue({ code: "custom", path: ["reportedChanges", index], message: "Partial reported window requires launch time" });
  }
  if (row.execution.kind === "fork" && row.execution.sourceChainId !== row.identity.chainId)
    ctx.addIssue({ code: "custom", path: ["execution", "sourceChainId"], message: "Fork must retain source identity" });
  if ((row.supply.status === "available" || row.supply.status === "stale") &&
      (row.supply.value.currency.chainId !== row.identity.chainId ||
       row.supply.value.currency.address.toLowerCase() !== row.identity.address.toLowerCase()))
    ctx.addIssue({ code: "custom", path: ["supply"], message: "Supply currency must match asset" });
});
export const sourceWarningSchema = z.strictObject({ source: sourceSchema,
  code: z.enum(["SOURCE_UNAVAILABLE", "SOURCE_RATE_LIMITED", "SOURCE_INVALID_DATA"]),
  retryAtMs: optionSchema(timestampSchema) });
export const sourceCoverageSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), source: sourceSchema, fetchedAtMs: timestampSchema }),
  z.strictObject({ status: z.literal("partial"), source: sourceSchema, fetchedAtMs: timestampSchema, warning: sourceWarningSchema }),
  z.strictObject({ status: z.literal("failed"), source: sourceSchema, warning: sourceWarningSchema }),
]);
export const catalogQuerySchema = z.strictObject({ search: z.string().max(200),
  sources: z.array(sourceSchema).min(1).max(sourceSchema.options.length).refine(v => new Set(v).size === v.length, "Duplicate sources"),
  sort: z.enum(["provider-ranking", "newest", "interleaved-discovery"]),
  pageSize: z.number().int().min(1).max(100),
  cursor: optionSchema(z.string().min(1).max(4096)),
});
export const catalogPageSchema = z.strictObject({ query: catalogQuerySchema,
  rows: z.array(catalogRowSchema), nextCursor: optionSchema(z.string().min(1).max(4096)),
  coverage: z.enum(["complete", "partial"]),
  sources: z.array(sourceCoverageSchema).min(1),
  freshness: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("fresh") }),
    z.strictObject({ status: z.literal("cached"), cachedAtMs: timestampSchema, servedAtMs: timestampSchema,
      failures: z.array(sourceWarningSchema).min(1) }),
  ]),
}).superRefine((page, ctx) => {
  const requested = page.query.sources;
  if (page.rows.length > page.query.pageSize)
    ctx.addIssue({ code: "custom", path: ["rows"], message: "Page exceeds requested size" });
  if (page.sources.length !== requested.length || new Set(page.sources.map(s => s.source)).size !== requested.length ||
      page.sources.some(s => !requested.includes(s.source)))
    ctx.addIssue({ code: "custom", path: ["sources"], message: "Coverage must describe every requested source exactly once" });
  for (const source of page.sources) if (source.status !== "complete" && source.source !== source.warning.source)
    ctx.addIssue({ code: "custom", path: ["sources"], message: "Warning source mismatch" });
  for (const [index, row] of page.rows.entries()) {
    if (row.provenance.some(source => !requested.includes(source)))
      ctx.addIssue({ code: "custom", path: ["rows", index, "provenance"], message: "Row provenance must belong to requested sources" });
    for (const key of ["price", "volume", "change", "supply", "supplyValueUsd"] as const) {
      const observation = row[key];
      if ((observation.status === "available" || observation.status === "stale") &&
          (!requested.includes(observation.context.source) || !row.provenance.includes(observation.context.source)))
        ctx.addIssue({ code: "custom", path: ["rows", index, key, "context", "source"], message: "Observation source must belong to row provenance and requested sources" });
    }
  }
  const failed = page.sources.filter(s => s.status === "failed").length;
  if ((page.coverage === "complete") !== page.sources.every(s => s.status === "complete") || failed === page.sources.length)
    ctx.addIssue({ code: "custom", path: ["coverage"], message: "Usable page requires successful coverage; partial requires degraded sources" });
  if (page.freshness.status === "cached") {
    const freshness = page.freshness;
    if (freshness.servedAtMs < freshness.cachedAtMs || freshness.failures.length !== requested.length ||
        new Set(freshness.failures.map(f => f.source)).size !== requested.length || freshness.failures.some(f => !requested.includes(f.source)))
      ctx.addIssue({ code: "custom", path: ["freshness"], message: "Cached outage requires every requested source failure and valid times" });
  }
});
export const catalogSnapshotSchema = z.strictObject({ version: z.literal(1), resource: z.literal("catalog"),
  streamId: z.string().min(1).max(256), revision: uint256Schema, page: catalogPageSchema });
export const catalogErrorSchema = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("CATALOG_UNAVAILABLE"), failedSources: z.array(sourceWarningSchema).min(1)
    .refine(v => new Set(v.map(s => s.source)).size === v.length, "Duplicate failed source") }),
  z.strictObject({ code: z.literal("INVALID_QUERY") }),
  z.strictObject({ code: z.literal("STALE_CURSOR") }),
  z.strictObject({ code: z.literal("RATE_LIMITED"), retryAtMs: optionSchema(timestampSchema) }),
]);
export const catalogHttpResponseSchema = z.union([
  z.strictObject({ status: z.literal(200), body: catalogSnapshotSchema }),
  z.strictObject({ status: z.literal(503), body: catalogErrorSchema.options[0] }),
  z.strictObject({ status: z.literal(400), body: catalogErrorSchema.options[1] }),
  z.strictObject({ status: z.literal(409), body: catalogErrorSchema.options[2] }),
  z.strictObject({ status: z.literal(429), body: catalogErrorSchema.options[3] }),
]);
export type CatalogRow = z.infer<typeof catalogRowSchema>;
export type CatalogPage = z.infer<typeof catalogPageSchema>;
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;
export type CatalogQuery = z.infer<typeof catalogQuerySchema>;
export type CatalogError = z.infer<typeof catalogErrorSchema>;
export type CatalogHttpResponse = z.infer<typeof catalogHttpResponseSchema>;
export type SourceWarning = z.infer<typeof sourceWarningSchema>;
