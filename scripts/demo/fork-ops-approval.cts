import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { stageRemoval, type StageRemoval } from "../../packages/catalog-contracts/src/fork-operations.js";
import { inspectApproval } from "../../packages/fusion-read/src/approvalProof";
import { decodeRuntime } from "../../packages/fusion-read/src/publicRuntime";

// The operator atomically replaces the file in a read-only directory mount.
// Open a new descriptor per request, never a path supplied by an API caller.
export async function approvalRecord(directory: string): Promise<Result<string, "NO_EVIDENCE" | "UNVERIFIED">> {
  try {
    const mount = await lstat(directory);
    if (!mount.isDirectory() || (mount.mode & 0o027) !== 0) return err("UNVERIFIED");
    const file = await open(join(directory, "removal"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== mount.uid || stat.gid !== mount.gid ||
          (stat.mode & 0o137) !== 0 || stat.size > 8192) return err("UNVERIFIED");
      const bytes = Buffer.alloc(8193);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead === 0 || bytesRead !== stat.size) return err("UNVERIFIED");
      return ok(bytes.toString("utf8", 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (cause instanceof Error && "code" in cause)
      return err(cause.code === "ENOENT" ? "NO_EVIDENCE" : "UNVERIFIED");
    throw cause;
  }
}

// Only the operator can install the record. The stage listener supplies
// the verified deployment and the queue selects the private loopback port.
export async function stageApproval(
  hash: string,
  record: string | undefined,
  runtime: unknown,
  port: number,
): Promise<Result<StageRemoval, "NO_EVIDENCE" | "UNVERIFIED">> {
  if (!record) return err("NO_EVIDENCE");
  let input: unknown;
  try {
    input = JSON.parse(record);
  } catch {
    return err("UNVERIFIED");
  }
  const proof = stageRemoval.safeParse(input);
  if (!proof.success) return err("UNVERIFIED");
  if (proof.data.hash !== hash) return err("NO_EVIDENCE");
  const current = decodeRuntime(runtime);
  if (current.kind === "error") return err("UNVERIFIED");
  const { manifest, pin } = current.value;
  const checked = await inspectApproval(
    "http://127.0.0.1:" + port,
    manifest,
    proof.data,
    { kind: "removed", proof: proof.data },
    pin,
  );
  if (checked.kind === "error") return err("UNVERIFIED");
  return ok({ ...checked.value, status: "removed", mode: "operator", poolBefore: 1, poolAfter: 0 });
}
