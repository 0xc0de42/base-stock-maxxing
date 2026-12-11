import { BrowserProvider, JsonRpcSigner, isError, isHexString, keccak256, type Signer, type TransactionReceipt, type TransactionResponse } from "ethers";
import { activityKey, readActivity, upsertActivity } from "./activity";
import { journalScope, readEntries, saveEntry, type Entry, type Reader, type ReviewedStep } from "./journal";
import { publishLaunchEvidence, type LaunchEvidence } from "./launchReceipt";
import { verifyOutcome, type MinedOutcome } from "./receiptChecks";
import { errorMessage, hashValue, sameAddress } from "./units";
import type { Address, Progress } from "./types";

const running = new Set<string>();
const recovering = new Set<string>();
const lastHash = (entry: Entry) => entry.hashes.at(-1);
function stepKey(scope: string, step: ReviewedStep["step"], target: Address) {
  return hashValue([scope, step === "reset" ? "approval" : step, target.toLowerCase()]);
}
function appendHash(entry: Entry, hash: string): void {
  if (!isHexString(hash, 32)) throw new Error("The wallet returned an invalid transaction hash.");
  if (lastHash(entry) !== hash) entry.hashes.push(hash);
}

function activity(entry: Entry) {
  const hash = lastHash(entry);
  if (!hash || typeof window === "undefined") return;
  const replacedHash = entry.hashes.length > 1 ? entry.hashes[0] : undefined;
  upsertActivity(activityKey(entry.scope), {
    hash, status: entry.status === "unknown" ? "pending" : entry.status, kind: entry.step === "reset" ? "approval" : entry.step,
    block: entry.mined?.number, at: entry.started, marketToken: entry.launch?.share ?? entry.fill?.token, tracked: true,
  }, replacedHash);
}

async function settle(reader: Reader, entry: Entry, receipt: TransactionReceipt) {
  const result = await verifyOutcome(reader, entry, receipt);
  appendHash(entry, receipt.hash);
  entry.status = result.status;
  entry.mined = result.block;
  entry.poolId = result.evidence?.poolId;
  delete entry.active;
  await saveEntry(reader.provider, entry);
  activity(entry);
  if (result.evidence) publishLaunchEvidence({ state: "verified", evidence: result.evidence });
  return result;
}

/** Locate the block where the wallet nonce advanced. A pre-send nonce is only a hint.
 * A different call can supersede an operation only when we know the actual submitted nonce. */
async function locateReceipt(reader: Reader, entry: Entry): Promise<TransactionReceipt | undefined> {
  const { provider } = reader;
  const hash = lastHash(entry);
  if (hash) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt) {
      if (receipt.hash !== hash) throw new Error("Receipt hash mismatch.");
      return receipt;
    }
    if (entry.nonce === undefined) {
      const tx = await provider.getTransaction(hash);
      if (tx && tx.hash === hash && sameAddress(tx.from, entry.account)) {
        entry.nonce = tx.nonce;
        await saveEntry(provider, entry);
      }
    }
  }
  const nonce = entry.nonce ?? entry.nonceHint;
  if (nonce === undefined || await provider.getTransactionCount(entry.account, "latest") <= nonce) return;
  let low = entry.block.number, high = await provider.getBlockNumber();
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (await provider.getTransactionCount(entry.account, mid) <= nonce) low = mid + 1;
    else high = mid;
  }
  const block = await provider.getBlock(low, true);
  const tx = block?.prefetchedTransactions.find(t => t.nonce === nonce && sameAddress(t.from, entry.account));
  if (!tx || (entry.nonce === undefined && (!tx.to || !sameAddress(tx.to, entry.target)
    || tx.value !== entry.value || keccak256(tx.data) !== entry.dataHash))) return;
  const receipt = await provider.getTransactionReceipt(tx.hash);
  if (receipt && receipt.hash === tx.hash && receipt.blockHash === block?.hash) return receipt;
}

function confirmedLaunch({ manifest }: Reader, entry: Entry): LaunchEvidence | undefined {
  const hash = lastHash(entry);
  if (!hash || !entry.launch || !entry.mined || entry.status !== "confirmed") return;
  const deposit = "issuanceModel" in manifest;
  return {
    ...entry.launch, factory: manifest.contracts.factory, chainId: manifest.chainId, account: entry.account, hash,
    issuanceModel: deposit ? "deposit" : "inventory", block: entry.mined, poolId: entry.poolId,
    ...(!deposit && manifest.venue === "clanker" && { clankerToken: entry.launch.share }),
  };
}

async function reconcile(reader: Reader, entry: Entry): Promise<LaunchEvidence | undefined> {
  if (running.has(entry.id)) return;
  const { provider } = reader;
  if (entry.mined) {
    const canonical = await provider.getBlock(entry.mined.number);
    if (!canonical?.hash || canonical.number !== entry.mined.number) return;
    const evidence = confirmedLaunch(reader, entry);
    if (canonical.hash === entry.mined.hash) return evidence;
    if (evidence) publishLaunchEvidence({ state: "reorged", evidence });
    delete entry.mined;
    entry.status = "reorged";
    entry.active = stepKey(entry.scope, entry.step, entry.target);
    await saveEntry(provider, entry);
    activity(entry);
  }
  const receipt = await locateReceipt(reader, entry);
  if (receipt && !running.has(entry.id)) return (await settle(reader, entry, receipt)).evidence;
}

/** Only the view that initiated this launch gets a read-only retry for its exact operation. */
export class PendingLaunch extends Error {
  constructor(message: string, readonly operation: Pick<Entry, "id" | "scope" | "account" | "launch" | "dataHash">) {
    super(message);
  }
}

export async function retryLaunch(reader: Reader, account: Address, { operation }: PendingLaunch): Promise<LaunchEvidence> {
  const [scope, network] = await Promise.all([journalScope(reader, account), reader.provider.getNetwork()]);
  if (!sameAddress(operation.account, account) || scope !== operation.scope || network.chainId !== BigInt(reader.manifest.chainId))
    throw new Error("Return to the wallet and deployment used for this launch.");
  if (recovering.has(scope)) throw new Error("Checking wallet activity. Check the launch status again shortly.");
  recovering.add(scope);
  try {
    const entry = (await readEntries(reader.provider, scope)).find(row => row.id === operation.id);
    if (!entry || entry.step !== "create" || entry.dataHash !== operation.dataHash || !sameAddress(entry.account, account)
      || !entry.launch || !operation.launch || !sameAddress(entry.launch.vault, operation.launch.vault)
      || !sameAddress(entry.launch.share, operation.launch.share))
      throw new Error("The original launch record is unavailable. Check wallet activity.");
    const evidence = await reconcile(reader, entry);
    if (evidence) return evidence;
    if (entry.status === "cancelled" || entry.status === "reverted" || entry.status === "replaced")
      throw new Error("Launch " + entry.status + ". Return to the previous step to prepare a new review.");
    throw new Error("Waiting for the verified launch receipt. Check again shortly.");
  } finally { recovering.delete(scope); }
}

export async function recoverTransactions(reader: Reader, account: Address): Promise<void> {
  const scope = await journalScope(reader, account);
  if (recovering.has(scope)) return;
  recovering.add(scope);
  try {
    const entries = (await readEntries(reader.provider, scope)).filter(row => sameAddress(row.account, account));
    if (!entries.length || (await reader.provider.getNetwork()).chainId !== BigInt(reader.manifest.chainId)) return;
    // Older journal entries already carry the verified execution even when their v1 summaries do not.
    if (typeof window !== "undefined") {
      const existing = readActivity(activityKey(scope));
      const known = new Set(existing.flatMap(row => [row.hash, row.replacedHash]));
      const missing = entries.filter(entry => lastHash(entry) && !known.has(lastHash(entry))).slice(0, 50 - existing.length);
      for (const entry of missing.reverse()) activity(entry);
    }
    const active = entries.filter(row => !row.mined);
    const recent = entries.filter(row => row.mined).slice(0, 12);
    // One failed RPC never changes the outcome or removes the outstanding operation.
    for (const entry of [...active, ...recent]) {
      try { await reconcile(reader, entry); }
      catch (error) { console.warn("Receipt verification deferred.", errorMessage(error)); }
    }
  } finally { recovering.delete(scope); }
}

export function resumeTransactions(reader: Reader, account: Address): void {
  if (typeof window === "undefined") return;
  void recoverTransactions(reader, account).catch(error => console.warn("Transaction recovery deferred.", errorMessage(error)));
}

export async function trackedTransaction(...args: Parameters<typeof trackedOutcome>): Promise<TransactionReceipt> {
  return (await trackedOutcome(...args)).receipt;
}

/** Sign exactly once. Browser wallets return their hash before ethers performs its first receipt lookup. */
export async function trackedOutcome(
  reader: Reader, intent: ReviewedStep, signer: Signer, progress: (p: Progress) => void,
  checkCurrent: (scope: string) => void = () => {}, gasLimit?: bigint,
): Promise<{ receipt: TransactionReceipt; evidence?: LaunchEvidence }> {
  const { provider, manifest } = reader;
  const { call, ...review } = structuredClone(intent);
  const [scope, nonceHint] = await Promise.all([journalScope(reader, review.account),
    provider.getTransactionCount(review.account, "pending")]);
  const active = stepKey(scope, review.step, call.to);
  const entry: Entry = { ...review, scope, id: hashValue([active, review.review, call.data]), started: Date.now(),
    nonceHint, hashes: [], status: "unknown", target: call.to, value: call.value, dataHash: keccak256(call.data), active };
  if (running.has(entry.id)) throw new Error("This review is already awaiting a wallet response.");
  running.add(entry.id);
  try {
    const claim = await saveEntry(provider, entry, "claim");
    if (claim.kind === "error" && claim.error.code === "DUPLICATE")
      throw new Error("This step was submitted or is still unresolved. Check wallet activity before preparing another operation.");
    if (claim.kind === "error" && typeof window !== "undefined")
      progress({ stage: "validating", message: "Browser storage is unavailable. Keep this tab open and save the transaction hash after submitting; recovery across tabs or reloads is unavailable." });
    let signing = false;
    let sent: TransactionResponse | undefined;
    try {
      // Estimation errors happen before the wallet can broadcast. Keep them retryable.
      const tx = { ...call, from: review.account, chainId: manifest.chainId, gasLimit };
      if (signer instanceof JsonRpcSigner && tx.gasLimit === undefined)
        tx.gasLimit = await signer.estimateGas(tx);
      const [account, walletNetwork, rpcBlock, walletBlock, head, rpcNetwork, authorized] = await Promise.all([
        signer.getAddress(), signer.provider?.getNetwork(), provider.getBlock(review.block.number),
        signer.provider?.getBlock(review.block.number), provider.getBlock("latest"), provider.getNetwork(),
        signer.provider instanceof BrowserProvider ? signer.provider.hasSigner(review.account) : true,
      ]);
      if (!authorized || !sameAddress(account, review.account) || rpcNetwork.chainId !== BigInt(manifest.chainId)
        || walletNetwork?.chainId !== rpcNetwork.chainId
        || rpcBlock?.hash !== review.block.hash || walletBlock?.hash !== review.block.hash
        || !head?.hash || head.number < review.block.number || head.timestamp >= review.expiresAt)
        throw new Error("The wallet, deployment or review block changed, or this review expired. Review again.");
      checkCurrent(scope);
      signing = true;
      if (signer instanceof JsonRpcSigner) appendHash(entry, await signer.sendUncheckedTransaction(tx));
      else {
        sent = await signer.sendTransaction(tx);
        appendHash(entry, sent.hash);
        entry.nonce = sent.nonce;
      }
    } catch (error) {
      if (!signing || isError(error, "ACTION_REJECTED") || (error instanceof Object && "code" in error && error.code === 4001)) {
        await saveEntry(provider, entry, "reject");
        throw error;
      }
      // Losing the transport after a prompt is ambiguous. Never retry the send.
      const message = "Wallet submission outcome unknown. Check wallet activity before retrying. " + errorMessage(error);
      throw review.step === "create" ? new PendingLaunch(message, entry) : new Error(message);
    }
    entry.status = "pending";
    const saved = await saveEntry(provider, entry);
    const hash = entry.hashes[0];
    activity(entry);
    const stage = review.step === "approval" || review.step === "reset" ? "approval_confirming" : "confirming";
    progress({ stage, hash, ...(saved.kind === "error" && typeof window !== "undefined"
      && { message: "Browser storage is unavailable. Save this transaction hash for tracking. " + hash }) });

    let receipt: TransactionReceipt | undefined;
    let outcome: MinedOutcome;
    try {
      if (sent) {
        try { receipt = (await sent.wait(1, 15_000)) ?? undefined; }
        catch (error) {
          if (isError(error, "TRANSACTION_REPLACED") || isError(error, "CALL_EXCEPTION")) receipt = error.receipt ?? undefined;
          else if (!isError(error, "TIMEOUT")) throw error;
        }
      }
      for (let i = 0; !receipt && i < 30; i++) {
        if (i) await new Promise(resolve => setTimeout(resolve, 2000));
        receipt = await locateReceipt(reader, entry);
      }
      if (!receipt) throw new Error("Receipt is still pending.");
      if (receipt.hash !== hash) {
        appendHash(entry, receipt.hash);
        await saveEntry(provider, entry);
      }
      outcome = await settle(reader, entry, receipt);
    } catch (error) {
      const message = errorMessage(error) + " Tracking continues. Check " + lastHash(entry) + " before retrying.";
      progress({ stage: receipt ? "failed" : stage, hash: lastHash(entry), message });
      throw review.step === "create" ? new PendingLaunch(message, entry) : new Error(message);
    }
    const { status, evidence } = outcome;
    const replacement = receipt.hash === hash ? {} : { replacedHash: hash };
    if (status !== "confirmed") {
      const message = status === "replaced" ? "Transaction replaced with a different call."
        : status === "cancelled" ? "Transaction cancelled in the wallet." : "Transaction reverted onchain.";
      progress({ stage: status === "replaced" || status === "cancelled" ? status : "failed", hash: receipt.hash,
        transactionStatus: status === "replaced" || status === "cancelled" ? status : "reverted", ...replacement, message });
      throw new Error(message);
    }
    if (receipt.hash !== hash) progress({ stage: "replaced", hash: receipt.hash, ...replacement,
      transactionStatus: "confirmed", message: "Wallet fee replacement confirmed the reviewed transaction." });
    return { receipt, evidence };
  } finally { running.delete(entry.id); }
}
