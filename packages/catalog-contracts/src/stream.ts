import { z } from "zod";
import { catalogSnapshotSchema } from "./catalog.js";
import { uint256Schema } from "./primitives.js";
import { decode, type ContractValidationError } from "./decode.js";
import { err, type Result } from "./result.js";
/** Catalog changes replace a page atomically; they are never merged by array index. */
export const catalogStreamMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ version: z.literal(1), type: z.literal("snapshot"), snapshot: catalogSnapshotSchema }),
  z.strictObject({ version: z.literal(1), type: z.literal("replace"), previousRevision: uint256Schema, snapshot: catalogSnapshotSchema }),
  z.strictObject({ version: z.literal(1), type: z.literal("reset-required"), streamId: z.string().min(1).max(256),
    revision: uint256Schema, reason: z.literal("history-discarded") }),
]);
export type CatalogStreamMessage = z.infer<typeof catalogStreamMessageSchema>;
export type StreamDecodeError = ContractValidationError | { code: "INCOMPATIBLE_VERSION" };
export function decodeCatalogStreamMessage(input: unknown): Result<CatalogStreamMessage, StreamDecodeError> {
  if (typeof input === "object" && input !== null && "version" in input && input.version !== 1)
    return err({ code: "INCOMPATIBLE_VERSION" });
  return decode(catalogStreamMessageSchema, input);
}
