import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";

import { identityJson } from "../../../../../packages/fusion-read/src/identityDocument";
import type { RouteFailure } from "../../live/server/failure";
export { MAX_IDENTITY_BYTES } from "../../../../../packages/fusion-read/src/identityDocument";

/** Why an identity can't be stored or read. `STORAGE_FAILED` has the file system's error as its cause. */
type IdentityFailure = RouteFailure<
  "INVALID_DIRECTORY" | "INVALID_METADATA" | "INVALID_IDENTIFIER" | "STORAGE_FULL" | "STORAGE_FAILED"
>;

const storageFailed = (cause: unknown) => err({ code: "STORAGE_FAILED" as const, cause });
const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

function identityFile(directory: string, hash: string): Result<string, IdentityFailure> {
  return path.isAbsolute(directory)
    ? ok(path.join(directory, hash + ".json"))
    : err({ code: "INVALID_DIRECTORY", message: "Invalid identity directory." });
}

async function readStored(file: string): Promise<Result<Option<string>, IdentityFailure>> {
  try {
    return ok(some(await readFile(file, "utf8")));
  } catch (cause) {
    return hasCode(cause, "ENOENT") ? ok(none()) : storageFailed(cause);
  }
}

export function serializeIdentity(value: unknown): Result<string, IdentityFailure> {
  const result = identityJson(value);
  return result.kind === "error"
    ? err({ code: "INVALID_METADATA", message: "Invalid identity metadata." })
    : ok(result.value);
}

/** Stores an identity in the absolute `directory` under the hash of its content, and returns that hash. */
export async function storeIdentity(value: unknown, directory: string): Promise<Result<string, IdentityFailure>> {
  const json = serializeIdentity(value);
  if (json.kind === "error") return json;
  const hash = createHash("sha256").update(json.value).digest("hex");
  const file = identityFile(directory, hash);
  if (file.kind === "error") return file;
  try {
    await mkdir(directory, { recursive: true });
    const stored = await readStored(file.value);
    if (stored.kind === "error") return stored;
    if (stored.value.kind === "some") return ok(hash);
    if ((await readdir(directory)).length >= 256)
      return err({ code: "STORAGE_FULL", message: "Local metadata storage is full." });
  } catch (cause) {
    return storageFailed(cause);
  }
  try {
    await writeFile(file.value, json.value, { flag: "wx" });
  } catch (cause) {
    // Another upload of the same content may have stored it in the meantime.
    if (!hasCode(cause, "EEXIST")) return storageFailed(cause);
  }
  return ok(hash);
}

/** The stored identity with this hash, as its exact JSON text, or none if the absolute `directory` has no such file. */
export async function readIdentity(hash: string, directory: string): Promise<Result<Option<string>, IdentityFailure>> {
  if (!/^[a-f0-9]{64}$/.test(hash)) return err({ code: "INVALID_IDENTIFIER", message: "Invalid metadata identifier." });
  const file = identityFile(directory, hash);
  return file.kind === "error" ? file : readStored(file.value);
}
