import { err, ok, type Result } from "@fusion/catalog-contracts";
import { stageRemoval, type StageRemoval } from "../../packages/catalog-contracts/src/fork-operations.js";
import { inspectApproval } from "../../packages/fusion-read/src/approvalProof";
import { decodeRuntime } from "../../packages/fusion-read/src/publicRuntime";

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
