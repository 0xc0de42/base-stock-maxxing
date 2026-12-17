import { z } from "zod";
import { assetRowSchema, nonnegativeDecimalSchema } from "./asset.js";
import { addressSchema, blockSchema, executionContextSchema } from "./primitives.js";
import { err, ok } from "./result.js";

const unique = (items: string[]) => new Set(items.map(item => item.toLowerCase())).size === items.length;
export const nestedCatalogRequestSchema = z.strictObject({
  factory: addressSchema, kind: z.enum(["picker", "markets"]), draftKey: z.string().min(1).max(4096),
  selected: z.array(addressSchema).max(10).refine(unique), search: z.string().max(256),
  composition: z.enum(["all", "standard", "nested"]), offset: z.number().int().min(0).max(20000),
  limit: z.number().int().min(1).max(50), block: blockSchema.optional(),
}).refine(q => q.offset === 0 || !!q.block, "Continuation requires a block");
export const nestedCatalogResponseSchema = z.strictObject({
  request: nestedCatalogRequestSchema, block: blockSchema, execution: executionContextSchema,
  coverage: z.enum(["partial", "complete"]), total: z.number().int().nonnegative(),
  rows: z.array(assetRowSchema).max(50), platformTvlUsdc: nonnegativeDecimalSchema, platformVolume24hUsdc: nonnegativeDecimalSchema.optional(),
  selected: z.array(z.strictObject({ address: addressSchema,
    reason: z.enum(["eligible", "unknown", "nested", "unavailable", "capacity"]) })).max(10),
}).refine(({ request, rows, block, total, execution, selected }) => {
  const matches = (b: z.infer<typeof blockSchema>) => b.number === block.number && b.hash === block.hash;
  return (!request.block || matches(request.block)) && unique(rows.map(r => r.identity.address)) &&
    selected.length === request.selected.length && selected.every((s,i) => s.address === request.selected[i]) &&
    rows.length === Math.min(request.limit, Math.max(0, total - request.offset)) && rows.every(r => {
      const e = r.extension;
      return e.kind === "fusion" && !!e.factory && r.identity.chainId === 8453 &&
        JSON.stringify(r.execution) === JSON.stringify(execution) && r.capabilities.deploymentId === request.factory.toLowerCase() &&
        (!e.basket || matches(e.basket.block)) && (e.backing.status === "unavailable" ||
          e.backing.status === "available" && matches(e.backing.value.block)) &&
        (request.composition === "all" || request.composition === e.basket?.composition) &&
        (request.kind === "markets" || (e.factory.toLowerCase() === request.factory.toLowerCase() &&
          e.basket?.composition === "standard" && !request.selected.some(a => a.toLowerCase() === r.identity.address.toLowerCase())));
    });
}, "Inconsistent basket page");
export type NestedCatalogRequest = z.infer<typeof nestedCatalogRequestSchema>;
export type NestedCatalogResponse = z.infer<typeof nestedCatalogResponseSchema>;

const draft = z.array(z.strictObject({
  address: addressSchema, weightBps: z.number().int().positive().max(10000),
  kind: z.enum(["token", "child"]), depth: z.literal(0), executionLegs: z.number().int().min(1).max(10),
})).min(1).max(10);
/** Structural review only. Use freshly verified leg counts and simulate actual weighted amounts separately. */
export function validateBasketDraft(input: unknown) {
  const parsed = draft.safeParse(input);
  if (!parsed.success || !unique(parsed.data.map(d => d.address)) ||
      parsed.data.some(d => d.kind === "token" && d.executionLegs !== 1) ||
      parsed.data.reduce((sum, d) => sum + d.weightBps, 0) !== 10000) return err({ code: "INVALID_COMPOSITION" as const });
  const executionLegs = parsed.data.reduce((sum, d) => sum + d.executionLegs, 0);
  return executionLegs <= 20 ? ok({ executionLegs }) : err({ code: "LEG_LIMIT" as const });
}
