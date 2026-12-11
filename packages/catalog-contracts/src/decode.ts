import { z } from "zod";
import { err, ok, type Result } from "./result.js";
import { catalogHttpResponseSchema, catalogSnapshotSchema } from "./catalog.js";
export type ContractValidationError = {
  code: "INVALID_CONTRACT";
  issues: ReadonlyArray<{ path: string; message: string }>;
};
/** Never leaks rejected input values in diagnostic output. */
export function decode<T extends z.ZodType>(schema: T, input: unknown): Result<z.output<T>, ContractValidationError> {
  const result = schema.safeParse(input);
  return result.success ? ok(result.data) : err({ code: "INVALID_CONTRACT", issues: result.error.issues.map(issue => ({
    path: issue.path.map(String).join("."), message: issue.message,
  })) });
}
export const decodeCatalogResponse = (input: unknown) => decode(catalogHttpResponseSchema, input);
export const decodeCatalogSnapshot = (input: unknown) => decode(catalogSnapshotSchema, input);
