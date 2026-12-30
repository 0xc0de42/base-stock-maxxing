import { z } from "zod";
import { nestedActionSchema } from "./nestedSimulation.js";
import { addressSchema, hashSchema, optionSchema, uint256Schema } from "./primitives.js";

const child = addressSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
const probe = z.strictObject({ child, count: z.int().min(1).max(10) });
export const maxChildChecks = 128;
export const childAnswers = z.strictObject({
  draftDigest: hashSchema,
  answers: z.array(probe.extend({ admission: z.enum(["eligible", "unavailable", "unknown"]) })).max(maxChildChecks),
});

// Internal contract. No caller-specified preview, target, calldata or overrides.
// Backing only sizes the discarded trial. The reader resolves the child,
// holdings and supply independently from the canonical deployment.
export const reviewPayload = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("basket"), action: nestedActionSchema }),
  z
    .strictObject({
      kind: z.literal("child"),
      draftDigest: hashSchema,
      selected: z.array(addressSchema.toLowerCase()).max(10),
      candidates: z
        .array(probe.extend({ backing: optionSchema(uint256Schema) }))
        .min(1)
        .max(maxChildChecks),
    })
    .refine(
      ({ selected, candidates }) =>
        new Set(selected).size === selected.length &&
        new Set(candidates.map((candidate) => candidate.child)).size === candidates.length &&
        candidates.every(
          (candidate) => candidate.count === selected.length + Number(!selected.includes(candidate.child)),
        ),
    ),
]);
export type ReviewPayload = z.output<typeof reviewPayload>;
export type ChildAnswers = z.output<typeof childAnswers>;

// Call on schema-normalized inputs, so JSONB's object-key ordering never
// changes the digest. Arrays (assets, amounts and candidates) stay ordered.
export async function reviewDigest(input: ReviewPayload | readonly string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "0x" + Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
