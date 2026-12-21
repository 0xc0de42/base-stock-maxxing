import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_IDENTITY_BYTES = 5 * 1024 * 1024;
function directory() {
  const dir = process.env.FUSION_IDENTITY_DIRECTORY;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Invalid identity directory.");
  return dir;
}
export function serializeIdentity(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid identity metadata.");
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.symbol !== "string" || typeof record.description !== "string") throw new Error("Identity requires name, symbol and description.");
  if (record.name.length > 50 || record.symbol.length > 25) throw new Error("Identity name or symbol is too long.");
  if (record.image !== undefined && (typeof record.image !== "string" || !/^(https:\/\/|ipfs:\/\/|data:image\/(png|jpeg|gif|webp);base64,)/.test(record.image))) throw new Error("Unsupported identity image.");
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > MAX_IDENTITY_BYTES) throw new Error("Identity metadata exceeds 5 MB.");
  return json;
}
export async function storeIdentity(value: unknown): Promise<string> {
  const json = serializeIdentity(value);
  const hash = createHash("sha256").update(json).digest("hex");
  await mkdir(directory(), { recursive: true });
  const file = path.join(directory(), hash + ".json");
  try { await readFile(file); return hash; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if ((await readdir(directory())).length >= 256) throw new Error("Local metadata storage is full.");
  try { await writeFile(file, json, { flag: "wx" }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return hash;
}
export async function readIdentity(hash: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid metadata identifier.");
  return readFile(path.join(directory(), hash + ".json"), "utf8");
}
