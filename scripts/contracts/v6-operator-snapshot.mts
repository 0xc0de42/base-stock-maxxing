import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { hash, instanceId, save } from "./strategy-journal.mts";
import type { JsonRpcProvider } from "ethers";

const snapshot = z.object({
  id: z.string().regex(/^0x[\da-f]+$/), instance: hash, configuration: hash,
  block: z.number().int().positive(), blockHash: hash,
});
type Snapshot = z.infer<typeof snapshot>;

async function restore(provider: JsonRpcProvider, saved: Snapshot, path: string): Promise<Result<true, string>> {
  try {
    const current = await instanceId(provider);
    if (current.kind !== "some" || current.value !== saved.instance ||
        (await provider.getBlock(saved.block))?.hash !== saved.blockHash) return err("SNAPSHOT_FORK_CHANGED");
    if (await provider.send("evm_revert", [saved.id]) !== true ||
        (await provider.getBlock("latest"))?.hash !== saved.blockHash) return err("SNAPSHOT_RESTORE_FAILED");
    unlinkSync(path);
    return ok(true);
  } catch {
    return err("SNAPSHOT_RESTORE_FAILED");
  }
}

export async function recoverSnapshot(provider: JsonRpcProvider, path: string, instance: string, configuration: string) {
  try {
    const saved = snapshot.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!saved.success || saved.data.instance !== instance || saved.data.configuration !== configuration)
      return err("SNAPSHOT_MISMATCH");
    return await restore(provider, saved.data, path);
  } catch {
    return err("INVALID_SNAPSHOT");
  }
}

/** Keep the funded fork and its journal separate from all provisional exit receipts. */
export async function withSnapshot(provider: JsonRpcProvider, path: string, instance: string, configuration: string,
  blockHash: string, run: () => Promise<Result<true, string>>): Promise<Result<true, string>> {
  if (existsSync(path)) return err("SNAPSHOT_ALREADY_OPEN");
  const head = await provider.getBlock("latest");
  const current = await instanceId(provider);
  if (!head || head.hash !== blockHash || current.kind !== "some" || current.value !== instance)
    return err("SNAPSHOT_FORK_CHANGED");
  const saved = snapshot.safeParse({
    id: await provider.send("evm_snapshot", []), instance, configuration, block: head.number, blockHash,
  });
  if (!saved.success) return err("SNAPSHOT_FAILED");
  let result: Result<true, string>;
  try {
    save(path, saved.data);
    result = await run();
  } catch {
    result = err("CLOSEOUT_VERIFICATION_FAILED");
  } finally {
    const restored = await restore(provider, saved.data, path);
    if (restored.kind === "error") result = restored;
  }
  return result;
}
