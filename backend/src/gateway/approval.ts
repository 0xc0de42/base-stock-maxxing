import { err, ok, type Result } from "@fusion/catalog-contracts";
import { inspectApproval, validStageRemoval, type StageRemoval } from "../../../packages/fusion-read/src/approvalProof";
import { decodeRuntime } from "../../../packages/fusion-read/src/publicRuntime";
import { RPC_UPSTREAM } from "../config/constants";
import { parseJson } from "../decode";

/** The operator supplies evidence outside the request. No pool controls are exposed. */
export async function stageApproval(
  hash: string,
  evidence: string | undefined,
  runtime: unknown,
): Promise<Result<StageRemoval, "NO_EVIDENCE" | "UNVERIFIED">> {
  if (!evidence) return err("NO_EVIDENCE");
  const decoded = parseJson(evidence);
  if (decoded.kind === "none") return err("UNVERIFIED");
  const proof = decoded.value;
  if (!validStageRemoval(proof) || proof.hash !== hash) return err("NO_EVIDENCE");
  const parsed = decodeRuntime(runtime);
  if (parsed.kind === "error") return err("UNVERIFIED");
  const { manifest, pin } = parsed.value;
  // This refuses a deployment without a vault, and a factory other than the one of the manifest.
  const checked = await inspectApproval(RPC_UPSTREAM, manifest, proof, { kind: "removed", proof }, pin);
  if (checked.kind === "error") return err("UNVERIFIED");
  return ok({ ...checked.value, status: "removed", mode: "operator", poolBefore: 1, poolAfter: 0 });
}
