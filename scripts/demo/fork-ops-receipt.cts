import { constants } from "node:fs";
import { open, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addressSchema, err, hashSchema, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";

// Receipt expectations only. This file never contains a signature, unsigned
// calldata or instructions that a restarted launcher could broadcast.
const receipt = z.strictObject({
  hash: hashSchema,
  executor: addressSchema,
  token: addressSchema,
  issuer: addressSchema,
  digest: hashSchema,
  kind: z.enum(["2", "3"]).transform(BigInt),
  positionId: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
});
export type Submitted = z.output<typeof receipt>;

const failed = err("RECEIPT_STORAGE_UNAVAILABLE" as const);
type Stored<T> = Result<T, "RECEIPT_STORAGE_UNAVAILABLE">;
export function receiptStorage(directory: string) {
  const path = join(directory, "unresolved-registration.json");
  async function load(): Promise<Stored<Option<Submitted>>> {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 2048 || info.uid !== process.getuid?.() || info.mode & 0o077) return failed;
        const raw: unknown = JSON.parse(await file.readFile("utf8"));
        const parsed = receipt.safeParse(raw);
        return parsed.success ? ok(some(parsed.data)) : failed;
      } finally {
        await file.close();
      }
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return ok(none());
      if (cause instanceof SyntaxError || (cause instanceof Error && "code" in cause)) return failed;
      throw cause;
    }
  }

  async function syncDirectory() {
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }

  // The queue holds its exclusive lock. A competing or interrupted reservation
  // must fence the signer even before the network sees the first byte.
  async function reserve(tx: Submitted): Promise<Stored<void>> {
    const data = { ...tx, kind: tx.kind.toString() };
    if (!receipt.safeParse(data).success) return failed;
    try {
      await writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
      await syncDirectory();
      return ok(undefined);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause) return failed;
      throw cause;
    }
  }
  async function clear(): Promise<Stored<void>> {
    try {
      await unlink(path);
      await syncDirectory();
      return ok(undefined);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause) return failed;
      throw cause;
    }
  }
  return { load, reserve, clear };
}
