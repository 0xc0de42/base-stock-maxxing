import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { identityJson } from "../../../../../packages/fusion-read/src/identityDocument";
export { MAX_IDENTITY_BYTES } from "../../../../../packages/fusion-read/src/identityDocument";
function directory() {
  const dir = process.env.FUSION_IDENTITY_DIRECTORY;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Invalid identity directory.");
  return dir;
}
export function serializeIdentity(value: unknown): string {
  const result = identityJson(value);
  if (result.kind === "error") throw new Error("Invalid identity metadata.");
  return result.value;
}
export async function storeIdentity(value: unknown): Promise<string> {
  const json = serializeIdentity(value);
  const hash = createHash("sha256").update(json).digest("hex");
  await mkdir(directory(), { recursive: true });
  const file = path.join(directory(), hash + ".json");
  try {
    await readFile(file);
    return hash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if ((await readdir(directory())).length >= 256) throw new Error("Local metadata storage is full.");
  try {
    await writeFile(file, json, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return hash;
}
export async function readIdentity(hash: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid metadata identifier.");
  return readFile(path.join(directory(), hash + ".json"), "utf8");
}
