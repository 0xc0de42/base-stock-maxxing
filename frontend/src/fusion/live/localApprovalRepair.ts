import { validRemoval } from "./approvalProof";
import { saveEntry, type Entry, type Reader } from "./journal";
import { sameAddress } from "./units";

/** Only the same-origin local operator can attest to removal from the complete pool.
 * Absence from either public read method alone never authorizes a release. */
export async function repairApproval({ manifest, provider }: Reader, entry: Entry): Promise<boolean> {
  const { deploymentBlock } = manifest;
  if (typeof window === "undefined" || !["localhost", "127.0.0.1"].includes(window.location.hostname)
    || manifest.chainId !== 31337 || deploymentBlock === undefined || entry.step !== "approval"
    || entry.value !== 0n || !sameAddress(entry.target, manifest.settlementToken)
    || (entry.status !== "unknown" && entry.status !== "pending") || !entry.active || entry.mined || entry.removedAt || entry.hashes.length !== 1) return false;
  const [hash] = entry.hashes;
  try {
    const response = await fetch("/api/local-approval-repair?hash=" + encodeURIComponent(hash),
      { mode: "same-origin", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const proof: unknown = await response.json();
    if (!validRemoval(proof) || proof.hash !== hash || proof.deploymentBlock !== deploymentBlock
      || proof.blockNumber < entry.block.number || !sameAddress(proof.sender, entry.account)
      || !sameAddress(proof.target, entry.target) || proof.dataHash !== entry.dataHash
      || (entry.nonce !== undefined && entry.nonce !== proof.nonce)) return false;
    const [network, anchor, block, receipt, tx, latest] = await Promise.all([
      provider.getNetwork(), provider.getBlock(deploymentBlock), provider.getBlock(proof.blockNumber),
      provider.getTransactionReceipt(hash), provider.getTransaction(hash), provider.getTransactionCount(entry.account, "latest"),
    ]);
    if (network.chainId !== 31337n || anchor?.number !== deploymentBlock || anchor.hash !== proof.deploymentHash
      || block?.number !== proof.blockNumber || block.hash !== proof.blockHash || receipt !== null || tx !== null
      || !Number.isSafeInteger(latest) || latest < 0 || latest >= proof.nonce) return false;
    const repaired: Entry = { ...entry, nonce: proof.nonce, status: "cancelled",
      removedAt: { number: block.number, hash: block.hash, timestamp: block.timestamp } };
    delete repaired.active;
    if ((await saveEntry(provider, repaired)).kind !== "ok") return false;
    Object.assign(entry, repaired);
    delete entry.active;
    return true;
  } catch (error) {
    console.warn("Local approval verification deferred.", error instanceof Error ? error.name : "RPC");
    return false;
  }
}
