import type { Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import {
  ANVIL_CHAIN_ID,
  APPROVAL_PROOF_MAX_BYTES,
  LOCAL_REPAIR_TIMEOUT_MS,
  STAGE_REPAIR_TIMEOUT_MS,
} from "../../config/constants";
import { logger } from "../../config/logger";
import { isStageRecoveryOrigin } from "../../config/publicEnv";
import { validRemoval, validStageRemoval, type ApprovalRemoval, type StageRemoval } from "./approvalProof";
import { saveEntry, type Entry, type Reader } from "./journal";
import { sameAddress } from "./units";

export function stageRecoveryEnabled(): boolean {
  return (
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    isStageRecoveryOrigin(window.location.origin)
  );
}

/** Asks the app's own server for the proof. The hosted demo and a local fork each accept only their own kind. */
function requestRemoval(hash: string, stage: boolean): Promise<Result<ApprovalRemoval | StageRemoval, HttpError>> {
  return createHttpClient({ fetcher: fetch }).read<ApprovalRemoval | StageRemoval>(
    {
      url: "/api/local-approval-repair?hash=" + encodeURIComponent(hash),
      timeoutMs: stage ? STAGE_REPAIR_TIMEOUT_MS : LOCAL_REPAIR_TIMEOUT_MS,
      maxBytes: APPROVAL_PROOF_MAX_BYTES,
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
    },
    stage ? z.custom<StageRemoval>(validStageRemoval) : z.custom<ApprovalRemoval>(validRemoval),
  );
}

/** Only the same-origin operator can attest to removal from the complete pool.
 * Absence from either public read method alone never authorizes a release. */
export async function repairApproval({ manifest, provider }: Reader, entry: Entry): Promise<boolean> {
  const { deploymentBlock } = manifest;
  const stage = stageRecoveryEnabled();
  if (
    typeof window === "undefined" ||
    (!stage && !["localhost", "127.0.0.1"].includes(window.location.hostname)) ||
    manifest.chainId !== ANVIL_CHAIN_ID ||
    deploymentBlock === undefined ||
    entry.step !== "approval" ||
    entry.value !== 0n ||
    !sameAddress(entry.target, manifest.settlementToken) ||
    (entry.status !== "unknown" && entry.status !== "pending") ||
    !entry.active ||
    entry.mined ||
    entry.removedAt ||
    entry.hashes.length !== 1
  )
    return false;
  const [hash] = entry.hashes;
  const reply = await requestRemoval(hash, stage);
  if (reply.kind === "error") {
    // A refusal is the usual answer: the operator has not removed this transaction.
    if (reply.error.code !== "STATUS") logger.warn("approval.verify.deferred", { code: reply.error.code });
    return false;
  }
  const proof = reply.value;
  try {
    if (
      proof.hash !== hash ||
      proof.deploymentBlock !== deploymentBlock ||
      proof.blockNumber < entry.block.number ||
      !sameAddress(proof.sender, entry.account) ||
      !sameAddress(proof.target, entry.target) ||
      proof.dataHash !== entry.dataHash ||
      (entry.nonce !== undefined && entry.nonce !== proof.nonce)
    )
      return false;
    const [network, anchor, block, receipt, tx, latest] = await Promise.all([
      provider.getNetwork(),
      provider.getBlock(deploymentBlock),
      provider.getBlock(proof.blockNumber),
      provider.getTransactionReceipt(hash),
      provider.getTransaction(hash),
      provider.getTransactionCount(entry.account, "latest"),
    ]);
    if (
      network.chainId !== 31337n ||
      anchor?.number !== deploymentBlock ||
      anchor.hash !== proof.deploymentHash ||
      block?.number !== proof.blockNumber ||
      block.hash !== proof.blockHash ||
      receipt !== null ||
      tx !== null ||
      !Number.isSafeInteger(latest) ||
      latest < 0 ||
      latest >= proof.nonce ||
      (stage && latest !== proof.nextNonce)
    )
      return false;
    const repaired: Entry = {
      ...entry,
      nonce: proof.nonce,
      status: "cancelled",
      removedAt: { number: block.number, hash: block.hash, timestamp: block.timestamp },
    };
    delete repaired.active;
    if ((await saveEntry(provider, repaired)).kind !== "ok") return false;
    Object.assign(entry, repaired);
    delete entry.active;
    return true;
  } catch (error) {
    logger.warn("approval.verify.deferred", { name: error instanceof Error ? error.name : "RPC" });
    return false;
  }
}
