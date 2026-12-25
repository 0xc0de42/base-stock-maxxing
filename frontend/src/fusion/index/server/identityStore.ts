import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { identityJson } from "../../../../../packages/fusion-read/src/identityDocument";
export { MAX_IDENTITY_BYTES } from "../../../../../packages/fusion-read/src/identityDocument";

function identityFile(directory: string, hash: string): string {
  if (!path.isAbsolute(directory)) throw new Error("Invalid identity directory.");
  return path.join(directory, hash + ".json");
}
export function serializeIdentity(value: unknown): string {
  const result = identityJson(value);
  if (result.kind === "error") throw new Error("Invalid identity metadata.");
  return result.value;
}
/** Stores an identity in the absolute `directory` under the hash of its content, and returns that hash. */
export async function storeIdentity(value: unknown, directory: string): Promise<string> {
  const json = serializeIdentity(value);
  const hash = createHash("sha256").update(json).digest("hex");
  const file = identityFile(directory, hash);
  await mkdir(directory, { recursive: true });
  try {
    await readFile(file);
    return hash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if ((await readdir(directory)).length >= 256) throw new Error("Local metadata storage is full.");
  try {
    await writeFile(file, json, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return hash;
}
export async function readIdentity(hash: string, directory: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid metadata identifier.");
  return readFile(identityFile(directory, hash), "utf8");
}
