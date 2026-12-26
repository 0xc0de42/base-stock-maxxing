import {
  BrowserProvider,
  JsonRpcSigner,
  isError,
  isHexString,
  keccak256,
  type Signer,
  type TransactionReceipt,
  type TransactionResponse,
} from "ethers";
import { indexedVault } from "../../../../packages/fusion-read/src/indexDeployment";
import { logger } from "../../config/logger";
import { activityKey, readActivity, upsertActivity } from "./activity";
import { journalScope, readEntries, saveEntry, type Entry, type Reader, type ReviewedStep } from "./journal";
import { repairApproval, stageRecoveryEnabled } from "./localApprovalRepair";
import { locateReceipt, nonceGap, retryRead } from "./receiptLookup";
import { publishLaunchEvidence, type LaunchEvidence } from "./launchReceipt";
import { verifyOutcome, type MinedOutcome } from "./receiptChecks";
import { receiptError } from "./receiptFailure";
import { errorMessage, hashValue, sameAddress } from "./units";
import type { Address, Progress } from "./types";

const running = new Set<string>();
const recovering = new Set<string>();
const lastHash = (entry: Entry) => entry.hashes.at(-1);
function stepKey(scope: string, step: ReviewedStep["step"], target: Address) {
  return hashValue([scope, step === "reset" ? "approval" : step, target.toLowerCase()]);
}
/** Keep a second tab from treating an in-flight wallet prompt as a lost response.
 * IndexedDB still owns the persistent lock after this tab closes. */
async function withLock<T>(active: string, run: () => Promise<T>): Promise<T | undefined> {
  if (running.has(active)) return;
  const execute = async () => {
    running.add(active);
    try {
      return await run();
    } finally {
      running.delete(active);
    }
  };
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request("fusion:" + active, { ifAvailable: true }, (lock) => (lock ? execute() : undefined));
  return execute();
}

function appendHash(entry: Entry, hash: string): void {
  if (!isHexString(hash, 32)) throw new Error("The wallet returned an invalid transaction hash.");
  if (lastHash(entry) === hash) return;
  entry.hashes = entry.hashes.filter((previous) => previous !== hash);
  entry.hashes.push(hash);
}

function activity(entry: Entry) {
  const hash = lastHash(entry);
  if (!hash || typeof window === "undefined") return;
  const replacedHash = entry.hashes.length > 1 ? entry.hashes[0] : undefined;
  upsertActivity(
    activityKey(entry.scope),
    {
      hash,
      status: entry.status === "unknown" ? "pending" : entry.status,
      kind: entry.step === "reset" ? "approval" : entry.step,
      block: entry.mined?.number,
      at: entry.started,
      marketToken: entry.launch?.share,
      tracked: true,
    },
    replacedHash,
  );
}

/** The steps of this module still report by throwing, so a refused receipt stops them here. */
async function verifiedOutcome(...args: Parameters<typeof verifyOutcome>): Promise<MinedOutcome> {
  const outcome = await verifyOutcome(...args);
  if (outcome.kind === "error") throw receiptError(outcome.error);
  return outcome.value;
}

async function settle(reader: Reader, entry: Entry, receipt: TransactionReceipt) {
  const result = await retryRead(() => verifiedOutcome(reader, entry, receipt));
  if ((await retryRead(() => journalScope(reader, entry.account))) !== entry.scope)
    throw new Error("The deployment changed during confirmation.");
  appendHash(entry, receipt.hash);
  entry.status = result.status;
  entry.mined = result.block;
  entry.poolId = result.evidence?.poolId;
  delete entry.active;
  const saved = await saveEntry(reader.provider, entry);
  if (saved.kind === "error" && saved.error.code !== "UNAVAILABLE")
    throw new Error("Transaction record changed during verification. Check wallet activity again.");
  activity(entry);
  if (result.evidence) publishLaunchEvidence({ state: "verified", evidence: result.evidence });
  return result;
}

function confirmedLaunch({ manifest }: Reader, entry: Entry): LaunchEvidence | undefined {
  const hash = lastHash(entry);
  if (!hash || !entry.launch || !entry.mined || entry.status !== "confirmed") return;
  return {
    ...entry.launch,
    factory: manifest.contracts.factory,
    chainId: manifest.chainId,
    account: entry.account,
    hash,
    issuanceModel: "deposit",
    block: entry.mined,
    poolId: entry.poolId,
  };
}

async function reconcile(reader: Reader, entry: Entry): Promise<LaunchEvidence | undefined> {
  if (entry.removedAt) return;
  return withLock(stepKey(entry.scope, entry.step, entry.target), () => reconcileLocked(reader, entry));
}

async function reconcileLocked(reader: Reader, entry: Entry): Promise<LaunchEvidence | undefined> {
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
  const receipt = await retryRead(() => locateReceipt(reader, entry));
  if (receipt) return (await settle(reader, entry, receipt)).evidence;
  if (stageRecoveryEnabled() && (await repairApproval(reader, entry))) activity(entry);
}

/** Only the view that initiated this launch gets a read-only retry for its exact operation. */
export class PendingLaunch extends Error {
  constructor(
    message: string,
    readonly operation: Pick<Entry, "id" | "scope" | "account" | "launch" | "dataHash">,
  ) {
    super(message);
  }
}

export async function retryLaunch(
  reader: Reader,
  account: Address,
  { operation }: PendingLaunch,
): Promise<LaunchEvidence> {
  const [scope, network] = await retryRead(() =>
    Promise.all([journalScope(reader, account), reader.provider.getNetwork()]),
  );
  if (
    !sameAddress(operation.account, account) ||
    scope !== operation.scope ||
    network.chainId !== BigInt(reader.manifest.chainId)
  )
    throw new Error("Return to the wallet and deployment used for this launch.");
  if (recovering.has(scope)) throw new Error("Checking wallet activity. Check the launch status again shortly.");
  recovering.add(scope);
  try {
    const entry = (await readEntries(reader.provider, scope)).find((row) => row.id === operation.id);
    if (
      !entry ||
      entry.step !== "create" ||
      entry.dataHash !== operation.dataHash ||
      !sameAddress(entry.account, account) ||
      !entry.launch ||
      !operation.launch ||
      !sameAddress(entry.launch.vault, operation.launch.vault) ||
      !sameAddress(entry.launch.share, operation.launch.share)
    )
      throw new Error("The original launch record is unavailable. Check wallet activity.");
    const restored = !!entry.terms && !!entry.mined;
    const evidence = await reconcile(reader, entry);
    if (restored && evidence) {
      // A persisted summary alone is insufficient evidence for a launch whose receipt can be checked against its review.
      const receipt = await retryRead(() => locateReceipt(reader, entry));
      const checked = receipt && receipt.hash === evidence.hash && (await verifiedOutcome(reader, entry, receipt));
      if (!checked || !checked.evidence)
        throw new Error("Waiting for the verified launch receipt. Check again shortly.");
      return checked.evidence;
    }
    if (evidence) return evidence;
    if (entry.status === "cancelled" || entry.status === "reverted" || entry.status === "replaced")
      throw new Error("Launch " + entry.status + ". Return to the previous step to prepare a new review.");
    throw new Error("Waiting for the verified launch receipt. Check again shortly.");
  } finally {
    recovering.delete(scope);
  }
}

export async function recoverTransactions(reader: Reader, account: Address): Promise<void> {
  const scope = await retryRead(() => journalScope(reader, account));
  if (recovering.has(scope)) return;
  recovering.add(scope);
  try {
    const entries = (await readEntries(reader.provider, scope)).filter((row) => sameAddress(row.account, account));
    if (!entries.length || (await reader.provider.getNetwork()).chainId !== BigInt(reader.manifest.chainId)) return;
    // Older journal entries already carry the verified execution even when their v1 summaries do not.
    if (typeof window !== "undefined") {
      const existing = readActivity(activityKey(scope));
      const known = new Set(existing.flatMap((row) => [row.hash, row.replacedHash]));
      const missing = entries
        .filter((entry) => lastHash(entry) && !known.has(lastHash(entry)))
        .slice(0, 50 - existing.length);
      for (const entry of missing.reverse()) activity(entry);
    }
    const active = entries.filter((row) => row.active && !row.mined);
    const recent = entries.filter((row) => row.mined).slice(0, 12);
    // One failed RPC never changes the outcome or removes the outstanding operation.
    for (const entry of [...active, ...recent]) {
      try {
        await reconcile(reader, entry);
      } catch (error) {
        logger.warn("receipt.verify.deferred", { reason: errorMessage(error) });
      }
    }
  } finally {
    recovering.delete(scope);
  }
}

export function resumeTransactions(reader: Reader, account: Address): void {
  if (typeof window === "undefined") return;
  void recoverTransactions(reader, account).catch((error) =>
    logger.warn("transactions.recover.deferred", { reason: errorMessage(error) }),
  );
}

export async function trackedTransaction(...args: Parameters<typeof trackedOutcome>): Promise<TransactionReceipt> {
  return (await trackedOutcome(...args)).receipt;
}

async function repairBeforeSigning(reader: Reader, entry: Entry): Promise<boolean> {
  if (!(await repairApproval(reader, entry))) return false;
  activity(entry);
  if (stageRecoveryEnabled())
    throw new Error("The previous approval was cancelled. Prepare a fresh review before signing.");
  return true;
}

const sameTerms = (a: Entry, b: Entry) => hashValue(a.terms ?? null) === hashValue(b.terms ?? null);

/** A lost approval response may have established an allowance. Verify it before even a funded retry. */
async function resolveOpenSteps(reader: Reader, rows: Entry[], next: Entry, signer: Signer) {
  for (const row of rows) {
    if (row.mined || row.removedAt || row.active === next.active) continue;
    if (!row.active || !sameAddress(row.account, next.account))
      throw new Error("The saved transaction does not match this wallet.");
    const resolved = await withLock(row.active, async () => {
      const receipt = await retryRead(() => locateReceipt(reader, row, signer.provider ?? undefined));
      if (!receipt) return repairBeforeSigning(reader, row);
      const { status } = await settle(reader, row, receipt);
      return row.step === "approval" && row.review === next.review && status === "confirmed" && sameTerms(row, next);
    });
    if (!resolved) throw new Error("Check the previous wallet operation and prepare a fresh review before signing.");
  }
}

/** Sign exactly once. Browser wallets return their hash before ethers performs its first receipt lookup. */
export async function trackedOutcome(
  reader: Reader,
  intent: ReviewedStep,
  signer: Signer,
  progress: (p: Progress) => void,
  checkCurrent: (scope: string) => void = () => {},
  gasLimit?: bigint,
  beforeSign?: () => Promise<void>,
  prepare?: () => Promise<{ block: ReviewedStep["block"]; gasLimit: bigint; beforeSign(): Promise<void> }>,
): Promise<{ receipt: TransactionReceipt; evidence?: LaunchEvidence }> {
  const { provider, manifest } = reader;
  const { call, ...review } = structuredClone(intent);
  const scope = await retryRead(() => journalScope(reader, review.account));

  const active = stepKey(scope, review.step, call.to);
  const entry: Entry = {
    ...review,
    scope,
    id: hashValue([active, review.review, call.data]),
    started: Date.now(),
    hashes: [],
    status: "unknown",
    target: call.to,
    value: call.value,
    dataHash: keccak256(call.data),
    active,
  };
  const prepareAndSubmit = async () => {
    const creation = entry.step === "create";
    const indexed = !!indexedVault(manifest);
    if (creation || indexed) checkCurrent(scope);
    if (indexed && !entry.terms) throw new Error("Missing strategy review.");
    const rows = await readEntries(provider, scope, indexed ? "all" : creation);
    const existing =
      rows.find((row) => row.active === active) ??
      rows.find((row) => creation && row.step === "create" && !row.mined && sameAddress(row.target, entry.target)) ??
      rows.find((row) => row.id === entry.id) ??
      rows.find((row) => entry.intentId && row.intentId === entry.intentId && row.status === "confirmed");
    if (existing) {
      if (!sameAddress(existing.account, entry.account) || !sameAddress(existing.target, entry.target))
        throw new Error("The saved wallet operation does not match this review.");
      if (!existing.removedAt) {
        if (
          !sameAddress(await signer.getAddress(), entry.account) ||
          (await signer.provider?.getNetwork())?.chainId !== BigInt(manifest.chainId)
        )
          throw new Error("Wallet changed. Prepare a fresh review.");
        const sameReview =
          existing.id === entry.id &&
          existing.review === entry.review &&
          existing.dataHash === entry.dataHash &&
          existing.intentId === entry.intentId &&
          sameTerms(existing, entry);
        // The draft commitment is also the factory salt. A refreshed review can
        // recover only the original predicted vault, never a sibling launch.
        const sameIntent = entry.intentId !== undefined && entry.intentId === existing.intentId;
        const sameOperation =
          existing.step === entry.step &&
          existing.value === entry.value &&
          (existing.id === entry.id ? sameReview : sameIntent) &&
          (!creation ||
            (existing.launch &&
              entry.launch &&
              sameAddress(existing.launch.vault, entry.launch.vault) &&
              sameAddress(existing.launch.share, entry.launch.share)));
        if (creation && (existing.id === entry.id || sameIntent) && !sameOperation)
          throw new Error("The saved launch does not match this review.");
        const receipt = await retryRead(() => locateReceipt(reader, existing, signer.provider ?? undefined));
        if (receipt) {
          const result = await settle(reader, existing, receipt);
          const sameApproval =
            !indexed &&
            existing.step === "approval" &&
            entry.step === "approval" &&
            existing.dataHash === entry.dataHash &&
            existing.value === entry.value;
          if (result.status === "confirmed" && (sameOperation || sameApproval)) {
            checkCurrent(scope);
            return { receipt, evidence: result.evidence };
          }
          if (creation || existing.id === entry.id || result.status === "confirmed")
            throw new Error("Previous transaction " + result.status + ". Prepare a fresh review.");
        } else if (!(await repairBeforeSigning(reader, existing))) {
          const hash = lastHash(existing);
          const gap = await nonceGap(reader, existing, signer.provider ?? undefined);
          const message =
            `This step was submitted or is still unresolved. Account ${review.account}, step ${review.step}.` +
            (hash ? ` Saved transaction ${hash}.` : " No transaction hash was recorded.") +
            gap +
            " Check wallet activity before preparing another operation.";
          throw sameOperation && creation ? new PendingLaunch(message, existing) : new Error(message);
        }
      }
      // Retain the cancelled operation even when the user retries the exact review.
      if (existing.removedAt && existing.id === entry.id) entry.id = hashValue([entry.id, existing.removedAt]);
    }
    if (indexed) await resolveOpenSteps(reader, rows, entry, signer);
    if (prepare) {
      const ready = await prepare();
      entry.started = Date.now();
      entry.block = ready.block;
      gasLimit = ready.gasLimit;
      beforeSign = ready.beforeSign;
    }
    // Preparation can submit its own approval. Serialize the writes to an indexed deployment after
    // that step and recheck the whole wallet/deployment scope in the journal claim.
    return indexed ? withLock(scope, submit) : submit();
  };
  const submit = async () => {
    entry.nonceHint = await retryRead(() => provider.getTransactionCount(review.account, "pending"));
    const claim = await saveEntry(provider, entry, "claim");
    if (claim.kind === "error") {
      if (claim.error.code === "DUPLICATE")
        throw new Error("This step is already submitted or unresolved in another tab.");
      if (typeof indexedDB !== "undefined")
        throw new Error("Transaction journal unavailable. Try again before signing.");
      if (typeof window !== "undefined")
        progress({
          stage: "validating",
          message:
            "Browser storage is unavailable. Keep this tab open and save the transaction hash after submitting; recovery across tabs or reloads is unavailable.",
        });
    }
    let signing = false;
    let sent: TransactionResponse | undefined;
    try {
      // Estimation errors happen before the wallet can broadcast. Keep them retryable.
      const tx = { ...call, from: review.account, chainId: manifest.chainId, gasLimit };
      if (signer instanceof JsonRpcSigner && tx.gasLimit === undefined) tx.gasLimit = await signer.estimateGas(tx);
      const [account, walletNetwork, rpcBlock, walletBlock, head, rpcNetwork, authorized] = await Promise.all([
        signer.getAddress(),
        signer.provider?.getNetwork(),
        provider.getBlock(entry.block.number),
        signer.provider?.getBlock(entry.block.number),
        provider.getBlock("latest"),
        provider.getNetwork(),
        signer.provider instanceof BrowserProvider ? signer.provider.hasSigner(review.account) : true,
      ]);
      if (
        !authorized ||
        !sameAddress(account, review.account) ||
        rpcNetwork.chainId !== BigInt(manifest.chainId) ||
        walletNetwork?.chainId !== rpcNetwork.chainId ||
        rpcBlock?.hash !== entry.block.hash ||
        walletBlock?.hash !== entry.block.hash ||
        !head?.hash ||
        head.number < entry.block.number ||
        head.timestamp >= review.expiresAt
      )
        throw new Error("The wallet, deployment or review block changed, or this review expired. Review again.");
      if ((await retryRead(() => journalScope(reader, entry.account))) !== scope)
        throw new Error("The deployment changed. Review again.");
      await beforeSign?.();
      checkCurrent(scope);
      signing = true;
      if (signer instanceof JsonRpcSigner) appendHash(entry, await signer.sendUncheckedTransaction(tx));
      else {
        sent = await signer.sendTransaction(tx);
        appendHash(entry, sent.hash);
        entry.nonce = sent.nonce;
      }
    } catch (error) {
      if (
        !signing ||
        isError(error, "ACTION_REJECTED") ||
        (error instanceof Object && "code" in error && error.code === 4001)
      ) {
        await saveEntry(provider, entry, "reject");
        throw error;
      }
      // Losing the transport after a prompt is ambiguous. Never retry the send.
      const message =
        "Wallet submission outcome unknown. Check wallet activity before retrying. " + errorMessage(error);
      throw review.step === "create" ? new PendingLaunch(message, entry) : new Error(message);
    }
    entry.status = "pending";
    const saved = await saveEntry(provider, entry);
    const hash = entry.hashes[0];
    activity(entry);
    const stage = review.step === "approval" || review.step === "reset" ? "approval_confirming" : "confirming";
    progress({
      stage,
      hash,
      ...(saved.kind === "error" &&
        typeof window !== "undefined" && {
          message: "Browser storage is unavailable. Save this transaction hash for tracking. " + hash,
        }),
    });

    let receipt: TransactionReceipt | undefined;
    let outcome: MinedOutcome;
    try {
      if (sent) {
        try {
          receipt = (await sent.wait(1, 15_000)) ?? undefined;
        } catch (error) {
          if (isError(error, "TRANSACTION_REPLACED") || isError(error, "CALL_EXCEPTION"))
            receipt = error.receipt ?? undefined;
          else if (!isError(error, "TIMEOUT")) {
            receipt = await retryRead(() => locateReceipt(reader, entry));
            if (!receipt) throw error;
          }
        }
      }
      for (let i = 0; !receipt && i < 30; i++) {
        if (i) await new Promise((resolve) => setTimeout(resolve, 2000));
        receipt = await retryRead(() => locateReceipt(reader, entry, signer.provider ?? undefined));
        if (!receipt && !i) {
          const gap = await nonceGap(reader, entry, signer.provider ?? undefined);
          if (gap) progress({ stage, hash, message: gap.trim() });
        }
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
      const message =
        status === "replaced"
          ? "Transaction replaced with a different call."
          : status === "cancelled"
            ? "Transaction cancelled in the wallet."
            : "Transaction reverted onchain.";
      progress({
        stage: status === "replaced" || status === "cancelled" ? status : "failed",
        hash: receipt.hash,
        transactionStatus: status === "replaced" || status === "cancelled" ? status : "reverted",
        ...replacement,
        message,
      });
      throw new Error(message);
    }
    if (receipt.hash !== hash)
      progress({
        stage: "replaced",
        hash: receipt.hash,
        ...replacement,
        transactionStatus: "confirmed",
        message: "Wallet fee replacement confirmed the reviewed transaction.",
      });
    return { receipt, evidence };
  };
  const outcome = await withLock(active, prepareAndSubmit);
  if (!outcome) throw new Error("This step is unresolved in another tab.");
  return outcome;
}
