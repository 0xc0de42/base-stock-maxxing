import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

export const MAX_IDENTITY_BYTES = 5 * 1024 * 1024;
const document = z.looseObject({
  name: z.string().max(50),
  symbol: z.string().max(25),
  description: z.string(),
  image: z
    .string()
    .regex(/^(https:\/\/|ipfs:\/\/|data:image\/(png|jpeg|gif|webp);base64,)/)
    .optional(),
});

export function identityJson(input: unknown): Result<string, "INVALID_IDENTITY"> {
  if (!document.safeParse(input).success) return err("INVALID_IDENTITY");
  try {
    // Keep the original property order so previously issued content hashes remain valid.
    const json = JSON.stringify(input);
    return Buffer.byteLength(json) <= MAX_IDENTITY_BYTES ? ok(json) : err("INVALID_IDENTITY");
  } catch {
    return err("INVALID_IDENTITY");
  }
}
