import { z } from "zod";
import { nestedSimulationSchema, nestedSimulationErrorSchema, type NestedAction } from "./nestedSimulation.js";

const result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ok"), value: nestedSimulationSchema }),
  z.strictObject({ kind: z.literal("error"), error: nestedSimulationErrorSchema }),
]);

/** Both actions are normalized by nestedActionSchema, including property order. */
export function decodeNestedResult(action: NestedAction, input: unknown) {
  const decoded = result.safeParse(input);
  if (decoded.success && (decoded.data.kind === "error" ||
      JSON.stringify(decoded.data.value.action) === JSON.stringify(action))) return decoded.data;
  return { kind: "error", error: { code: "INCOMPLETE" } } as const;
}
