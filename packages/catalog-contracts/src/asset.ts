import { z } from "zod";
import { clankerPath } from "./route-schema.js";
import { assetImageSchema } from "./image.js";
import { addressSchema, assetIdentitySchema, blockSchema, executionContextSchema, intervalSchema, optionSchema, rawAmountSchema, timestampSchema, uint256Schema } from "./primitives.js";

export const assetSourceSchema = z.enum(["fusion", "clanker", "stocks"]);
/** The currency a Clanker launch pool pairs its token with, on Base. */
export const pairTypeSchema = z.enum(["USDC", "WETH", "ETH", "OTHER"]);
export type PairType = z.infer<typeof pairTypeSchema>;
/** Exact decimal notation only: callers round for display, never for transport. */
export const decimalSchema = z.string().max(256).regex(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/);
export const nonnegativeDecimalSchema = decimalSchema.refine(v => !v.startsWith("-"), "Expected nonnegative amount");
export const currencySchema = z.enum(["USD", "USDC"]);
export const assetObservationContextSchema = z.strictObject({
  source: assetSourceSchema, fetchedAtMs: timestampSchema, measuredAtMs: optionSchema(timestampSchema), block: optionSchema(blockSchema),
  derivation: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("reported") }),
    z.strictObject({ kind: z.literal("derived"), method: z.string().min(1).max(128), inputs: z.array(z.string().min(1).max(256)).min(1) }),
  ]),
});
export const assetObservationSchema = <T extends z.ZodType>(value: T) => z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), value, context: assetObservationContextSchema }),
  z.strictObject({ status: z.literal("stale"), value, context: assetObservationContextSchema, staleSinceMs: timestampSchema }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.enum(["integration-missing", "not-reported", "insufficient-history", "upstream-failure", "invalid-data", "incomplete-valuation", "zero-starting-value"]) }),
  z.strictObject({ status: z.literal("inapplicable"), reason: z.literal("not-a-product-metric") }),
]);
export const unitValueSchema = z.strictObject({ amount: nonnegativeDecimalSchema, currency: currencySchema,
  basis: z.enum(["market-price", "nav-per-share", "equity-reference"]), valuationMethod: z.string().min(1).max(128) });
export const supplyValueSchema = z.discriminatedUnion("basis", [
  z.strictObject({ basis: z.literal("provider-reported-unknown-supply"), amount: nonnegativeDecimalSchema, currency: currencySchema }),
  z.strictObject({ basis: z.enum(["total-supply", "circulating-supply", "share-supply"]), amount: nonnegativeDecimalSchema, currency: currencySchema,
    supply: rawAmountSchema, block: blockSchema }),
]);
export const returnValueSchema = z.strictObject({ amount: decimalSchema, unit: z.literal("percentage-points"),
  windowHours: z.union([z.literal(1), z.literal(4), z.literal(12), z.literal(24), z.literal(168)]),
  interval: optionSchema(intervalSchema), coverage: z.enum(["complete", "partial", "unknown"]),
  currency: currencySchema, basis: z.enum(["market-price", "nav-per-share", "equity-reference", "total-backing"]),
  valuationMethod: z.string().min(1).max(128),
}).superRefine((value, ctx) => {
  if (value.coverage !== "unknown" && value.interval.kind === "none") ctx.addIssue({ code: "custom", message: "Known coverage requires an interval" });
  if (value.interval.kind === "some") {
    if (value.interval.value.coverage !== value.coverage) ctx.addIssue({ code: "custom", message: "Coverage must match interval" });
    const extra = value.interval.value.endMs - value.interval.value.startMs - value.windowHours * 3_600_000;
    const tolerance = value.basis === "nav-per-share" && value.valuationMethod === "stored-route-spot-backing" ? 300_000 : 0;
    if (value.coverage === "complete" && (extra < 0 || extra > tolerance))
      ctx.addIssue({ code: "custom", message: "Complete return requires the full requested window" });
  }
});
export const backingValueSchema = z.strictObject({ amount: nonnegativeDecimalSchema, currency: currencySchema,
  coverage: z.enum(["complete", "partial"]), valuedConstituents: z.number().int().nonnegative(), totalConstituents: z.number().int().nonnegative(),
  block: blockSchema, valuationMethod: z.string().min(1).max(128),
}).refine(v => v.valuedConstituents <= v.totalConstituents && (v.coverage !== "complete" || v.valuedConstituents === v.totalConstituents), "Invalid valuation coverage");
const returnObservationSchema = assetObservationSchema(returnValueSchema);
const measured = optionSchema(nonnegativeDecimalSchema);
const position = z.strictObject({
  address: addressSchema, kind: z.enum(["token", "child", "cash"]), quantity: optionSchema(uint256Schema),
  valueUsdc: measured, currentPercent: measured, targetBps: optionSchema(z.number().int().min(1).max(10000)),
});
export const basketSnapshotSchema = z.strictObject({
  block: blockSchema, supply: optionSchema(uint256Schema), composition: z.enum(["standard", "nested"]),
  executionLegs: z.number().int().min(1).max(20),
  holdings: z.array(position).min(1).max(11),
  exposure: z.array(z.strictObject({
    chainId: z.literal(8453), address: addressSchema, kind: z.enum(["token", "cash"]),
    valueUsdc: measured, currentPercent: measured,
    sources: z.array(z.strictObject({ via: optionSchema(addressSchema), valueUsdc: measured, percentagePoints: measured })).min(1).max(11),
  })).max(21),
  parents: z.array(z.strictObject({ address: addressSchema, name: z.string().min(1).max(256),
    shares: uint256Schema, ownershipPercent: measured })),
}).refine(b => {
  const direct = b.holdings.filter(h => h.kind !== "cash");
  return direct.length > 0 && direct.length <= 10 && new Set(direct.map(h => h.address.toLowerCase())).size === direct.length &&
    (b.composition === "nested" ? direct.some(h => h.kind === "child") && b.executionLegs >= direct.length
      : direct.every(h => h.kind === "token") && b.executionLegs === direct.length);
}, "Inconsistent basket composition");
export type BasketSnapshot = z.infer<typeof basketSnapshotSchema>;

const completeInterval = intervalSchema.refine(i => i.coverage === "complete");
export const basketHistorySchema = z.strictObject({
  return7d: returnObservationSchema.refine(o => o.status !== "available" && o.status !== "stale" ||
    o.value.windowHours === 168 && o.value.basis === "nav-per-share" && o.value.currency === "USDC" && o.value.coverage === "complete"),
  sinceLaunch: assetObservationSchema(z.strictObject({
    amount: decimalSchema, unit: z.literal("percentage-points"), interval: completeInterval,
    currency: z.literal("USDC"), basis: z.literal("nav-per-share"), valuationMethod: z.literal("stored-route-spot-backing"),
  })),
  points: z.array(z.strictObject({ block: blockSchema, atMs: timestampSchema, navPerShareUsdc: nonnegativeDecimalSchema }))
    .refine(points => points.every((p,i) => !i || p.atMs > points[i-1].atMs)),
  volume24h: optionSchema(z.strictObject({
    directUsdc: nonnegativeDecimalSchema, nestedUsdc: nonnegativeDecimalSchema, internalUsdc: nonnegativeDecimalSchema,
  })),
});
export type BasketHistory = z.infer<typeof basketHistorySchema>;

export const assetRowSchema = z.strictObject({
  identity: assetIdentitySchema, execution: executionContextSchema,
  classification: z.enum(["token", "stock-token", "fusion-portfolio"]),
  /** Absent for assets without an indexed Clanker launch and until the launch's pair is read. It
   * describes the pool only and never establishes that a route is executable. */
  pairType: pairTypeSchema.optional(),
  metadata: z.strictObject({ name: z.string().min(1).max(256), symbol: z.string().min(1).max(64), image: optionSchema(assetImageSchema),
    creator: optionSchema(z.strictObject({ address: addressSchema, role: z.enum(["creator", "deployer", "admin", "provider-reported"]) })), createdAtMs: optionSchema(timestampSchema) }),
  provenance: z.array(assetSourceSchema).min(1).max(assetSourceSchema.options.length).refine(v => new Set(v).size === v.length, "Duplicate provenance"),
  valuation: z.strictObject({ primary: assetObservationSchema(unitValueSchema), alternatives: z.array(assetObservationSchema(unitValueSchema)).max(4) }),
  returns: z.strictObject({ "1h": returnObservationSchema, "4h": returnObservationSchema, "12h": returnObservationSchema, "24h": returnObservationSchema }),
  supplyValue: assetObservationSchema(supplyValueSchema),
  volume24h: assetObservationSchema(z.strictObject({ amount: nonnegativeDecimalSchema, currency: currencySchema, interval: intervalSchema, venues: z.array(z.string().min(1).max(128)).min(1) })),
  holders: assetObservationSchema(z.strictObject({ count: z.string().regex(/^(0|[1-9][0-9]*)$/), methodology: z.literal("positive-balance-addresses") })),
  capabilities: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("verified"), deploymentId: z.string().min(1).max(128), block: blockSchema, funding: z.boolean(), redemption: z.boolean(),
      clankerRoute: clankerPath.optional(), tokenDecimals: z.int().min(0).max(18).optional() }),
    z.strictObject({ status: z.literal("unverified"), deploymentId: z.string().min(1).max(128) }),
    z.strictObject({ status: z.literal("unavailable"), deploymentId: z.string().min(1).max(128), reason: z.enum(["unsupported-deployment", "unsupported-asset", "route-unavailable"]) }),
  ]),
  extension: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("none") }), z.strictObject({
    kind: z.literal("fusion"),
    /** The owning registry when one discovery scope includes multiple factories. */
    factory: addressSchema.optional(),
    basket: basketSnapshotSchema.optional(), history: basketHistorySchema.optional(),
    backing: assetObservationSchema(backingValueSchema), backingChange7d: returnObservationSchema,
  })]),
}).superRefine((row, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const caps = row.capabilities;
  if (caps.status === "verified" && caps.tokenDecimals !== undefined && !caps.clankerRoute)
    issue("Clanker precision requires a registered path");
  if (caps.status === "verified" && caps.clankerRoute &&
    (!caps.funding || !caps.redemption || row.classification !== "token" || !row.provenance.includes("clanker")))
    issue("A registered path requires a verified two-way Clanker token");
  if ((row.classification === "fusion-portfolio") !== (row.extension.kind === "fusion")) issue("Fusion classification requires its extension exclusively");
  if (row.classification === "fusion-portfolio" && !row.provenance.includes("fusion")) issue("Fusion identity requires registry provenance");
  if (row.execution.kind === "fork" && row.execution.sourceChainId !== row.identity.chainId) issue("Fork must retain source identity");
  for (const [key, hours] of [["1h", 1], ["4h", 4], ["12h", 12], ["24h", 24]] as const) {
    const metric = row.returns[key];
    if ((metric.status === "available" || metric.status === "stale") && metric.value.windowHours !== hours) issue("Return window does not match its key");
    const primary = row.valuation.primary;
    if ((metric.status === "available" || metric.status === "stale") && (primary.status === "available" || primary.status === "stale") &&
      (metric.value.currency !== primary.value.currency || metric.value.basis !== primary.value.basis || metric.value.valuationMethod !== primary.value.valuationMethod)) issue("Return must match primary valuation currency, basis and method");
  }
  if (row.extension.kind === "fusion") {
    const backing = row.extension.backing;
    const primary = row.valuation.primary;
    if ((primary.status === "available" || primary.status === "stale") && primary.value.basis === "nav-per-share" &&
      (backing.status !== "available" && backing.status !== "stale" || (backing.status === "available" || backing.status === "stale") && backing.value.coverage !== "complete")) issue("NAV requires complete backing");
    const change = row.extension.backingChange7d;
    if ((change.status === "available" || change.status === "stale") && (change.value.windowHours !== 168 || change.value.basis !== "total-backing" || change.value.coverage !== "complete")) issue("Vault change requires complete seven-day backing history");
  }
});
export type AssetSource = z.infer<typeof assetSourceSchema>;
export type AssetRow = z.infer<typeof assetRowSchema>;
export type AssetObservationContext = z.infer<typeof assetObservationContextSchema>;
export type UnitValue = z.infer<typeof unitValueSchema>;
export type ReturnValue = z.infer<typeof returnValueSchema>;
