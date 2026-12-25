import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

/** Replace a reviewed data file in one step, so an interrupted refresh leaves the old one. */
export async function replaceJson(target: string, data: unknown) {
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
}
