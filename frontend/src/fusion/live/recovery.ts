import { none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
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
import {
  entriesBeforeSigning,
  journalScope,
  readEntries,
  saveEntry,
  type Entry,
  type Reader,
  type ReviewedStep,
} from "./journal";
import { repairApproval, stageRecoveryEnabled } from "./localApprovalRepair";
import { locateReceipt, nonceGap, retryRead } from "./receiptLookup";
import { publishLaunchEvidence, type LaunchEvidence } from "./launchReceipt";
import { verifyOutcome, type MinedOutcome } from "./receiptChecks";
import { refuse, type PendingLaunch, type StepFailure, type Tracked } from "./stepFailure";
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

function appendHash(entry: Entry, hash: string): Tracked<void> {
  if (!isHexString(hash, 32)) return refuse("INVALID_HASH", "The wallet returned an invalid transaction hash.");
  if (lastHash(entry) !== hash) {
    entry.hashes = entry.hashes.filter((previous) => previous !== hash);
    entry.hashes.push(hash);
  }
  return ok(undefined);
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

interface SettledStep extends MinedOutcome {
  receipt: TransactionReceipt;
}

async function settle(reader: Reader, entry: Entry, receipt: TransactionReceipt): Promise<Tracked<SettledStep>> {
  const outcome = await retryRead(() => verifyOutcome(reader, entry, receipt));
  if (outcome.kind === "error") return outcome;
  const scope = await retryRead(() => journalScope(reader, entry.account));
  if (scope.kind === "error") return scope;
  if (scope.value !== entry.scope) return refuse("DEPLOYMENT_CHANGED", "The deployment changed during confirmation.");
  const recorded = appendHash(entry, receipt.hash);
  if (recorded.kind === "error") return recorded;
  const { status, block, evidence } = outcome.value;
  entry.status = status;
  entry.mined = block;
  entry.poolId = evidence?.poolId;
  delete entry.active;
  const saved = await saveEntry(reader.provider, entry);
  if (saved.kind === "error" && saved.error.code !== "UNAVAILABLE")
    return refuse("RECORD_CHANGED", "Transaction record changed during verification. Check wallet activity again.");
  activity(entry);
  if (evidence) publishLaunchEvidence({ state: "verified", evidence });
  return ok({ status, block, evidence, receipt });
}

function confirmedLaunch({ manifest }: Reader, entry: Entry): Option<LaunchEvidence> {
  const hash = lastHash(entry);
  if (!hash || !entry.launch || !entry.mined || entry.status !== "confirmed") return none();
  return some({
    ...entry.launch,
    factory: manifest.contracts.factory,
    chainId: manifest.chainId,
    account: entry.account,
    hash,
    issuanceModel: "deposit",
    block: entry.mined,
    poolId: entry.poolId,
  });
}

/** The evidence of a launch, if this step is one and is confirmed. */
type Reconciled = Tracked<Option<LaunchEvidence>>;

async function reconcile(reader: Reader, entry: Entry): Promise<Reconciled> {
  if (entry.removedAt) return ok(none());
  const active = stepKey(entry.scope, entry.step, entry.target);
  return (await withLock(active, () => reconcileLocked(reader, entry))) ?? ok(none());
}

async function reconcileLocked(reader: Reader, entry: Entry): Promise<Reconciled> {
  const { provider } = reader;
  if (entry.mined) {
    const canonical = await provider.getBlock(entry.mined.number);
    if (!canonical?.hash || canonical.number !== entry.mined.number) return ok(none());
    const launch = confirmedLaunch(reader, entry);
    if (canonical.hash === entry.mined.hash) return ok(launch);
    if (launch.kind === "some") publishLaunchEvidence({ state: "reorged", evidence: launch.value });
    delete entry.mined;
    entry.status = "reorged";
    entry.active = stepKey(entry.scope, entry.step, entry.target);
    await saveEntry(provider, entry);
    activity(entry);
  }
  const receipt = await retryRead(() => locateReceipt(reader, entry));
  if (receipt.kind === "some") {
    const settled = await settle(reader, entry, receipt.value);
    if (settled.kind === "error") return settled;
    const { evidence } = settled.value;
    return ok(evidence ? some(evidence) : none());
  }
  if (stageRecoveryEnabled() && (await repairApproval(reader, entry))) activity(entry);
  return ok(none());
}

export async function retryLaunch(
  reader: Reader,
  account: Address,
  { operation }: PendingLaunch,
): Promise<Tracked<LaunchEvidence>> {
  const [verified, network] = await retryRead(() =>
    Promise.all([journalScope(reader, account), reader.provider.getNetwork()]),
  );
  if (verified.kind === "error") return verified;
  const scope = verified.value;
  if (
    !sameAddress(operation.account, account) ||
    scope !== operation.scope ||
    network.chainId !== BigInt(reader.manifest.chainId)
  )
    return refuse("WALLET_CHANGED", "Return to the wallet and deployment used for this launch.");
  if (recovering.has(scope)) return refuse("BUSY", "Checking wallet activity. Check the launch status again shortly.");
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
      return refuse("RECORD_UNAVAILABLE", "The original launch record is unavailable. Check wallet activity.");
    const waiting = refuse("RECEIPT_PENDING", "Waiting for the verified launch receipt. Check again shortly.");
    const restored = !!entry.terms && !!entry.mined;
    const reconciled = await reconcile(reader, entry);
    if (reconciled.kind === "error") return reconciled;
    const launch = reconciled.value;
    if (launch.kind === "some") {
      if (!restored) return ok(launch.value);
      // A persisted summary alone is insufficient evidence for a restored launch with reviewed terms.
      const receipt = await retryRead(() => locateReceipt(reader, entry));
      if (receipt.kind === "none" || receipt.value.hash !== launch.value.hash) return waiting;
      const checked = await verifyOutcome(reader, entry, receipt.value);
      if (checked.kind === "error") return checked;
      return checked.value.evidence ? ok(checked.value.evidence) : waiting;
    }
    if (entry.status === "cancelled" || entry.status === "reverted" || entry.status === "replaced")
      return refuse(
        "NOT_EXECUTED",
        "Launch " + entry.status + ". Return to the previous step to prepare a new review.",
      );
    return waiting;
  } finally {
    recovering.delete(scope);
  }
}

/** Refused only when the deployment can't be verified. An operation that can't be checked is logged and stays as it was. */
export async function recoverTransactions(reader: Reader, account: Address): Promise<Tracked<void>> {
  const verified = await retryRead(() => journalScope(reader, account));
  if (verified.kind === "error") return verified;
  const scope = verified.value;
  if (recovering.has(scope)) return ok(undefined);
  recovering.add(scope);
  try {
    const entries = (await readEntries(reader.provider, scope)).filter((row) => sameAddress(row.account, account));
    if (!entries.length || (await reader.provider.getNetwork()).chainId !== BigInt(reader.manifest.chainId))
      return ok(undefined);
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
        const reconciled = await reconcile(reader, entry);
        if (reconciled.kind === "error") logger.warn("receipt.verify.deferred", { reason: reconciled.error.message });
      } catch (error) {
        logger.warn("receipt.verify.deferred", { reason: errorMessage(error) });
      }
    }
    return ok(undefined);
  } finally {
    recovering.delete(scope);
  }
}

export function resumeTransactions(reader: Reader, account: Address): void {
  if (typeof window === "undefined") return;
  const deferred = (reason: string) => logger.warn("transactions.recover.deferred", { reason });
  void recoverTransactions(reader, account)
    .then((recovered) => {
      if (recovered.kind === "error") deferred(recovered.error.message);
    })
    .catch((error) => deferred(errorMessage(error)));
}

export async function trackedTransaction(
  ...args: Parameters<typeof trackedOutcome>
): Promise<Tracked<TransactionReceipt>> {
  const outcome = await trackedOutcome(...args);
  return outcome.kind === "ok" ? ok(outcome.value.receipt) : outcome;
}

/** Whether the approval was released, so that the next step may be signed. */
async function repairBeforeSigning(reader: Reader, entry: Entry): Promise<Tracked<boolean>> {
  if (!(await repairApproval(reader, entry))) return ok(false);
  activity(entry);
  if (stageRecoveryEnabled())
    return refuse("REVIEW_OUTDATED", "The previous approval was cancelled. Prepare a fresh review before signing.");
  return ok(true);
}

const sameTerms = (a: Entry, b: Entry) => hashValue(a.terms ?? null) === hashValue(b.terms ?? null);

/** A lost approval response may have established an allowance. Verify it before even a funded retry. */
async function resolveOpenSteps(reader: Reader, rows: Entry[], next: Entry, signer: Signer): Promise<Tracked<void>> {
  for (const row of rows) {
    if (row.mined || row.removedAt || row.active === next.active) continue;
    if (!row.active || !sameAddress(row.account, next.account))
      return refuse("RECORD_MISMATCH", "The saved transaction does not match this wallet.");
    const resolved = await withLock(row.active, async (): Promise<Tracked<boolean>> => {
      const receipt = await retryRead(() => locateReceipt(reader, row, signer.provider ?? undefined));
      if (receipt.kind === "none") return repairBeforeSigning(reader, row);
      const settled = await settle(reader, row, receipt.value);
      if (settled.kind === "error") return settled;
      return ok(
        row.step === "approval" &&
          row.review === next.review &&
          settled.value.status === "confirmed" &&
          sameTerms(row, next),
      );
    });
    if (resolved?.kind === "error") return resolved;
    if (!resolved?.value)
      return refuse("UNRESOLVED", "Check the previous wallet operation and prepare a fresh review before signing.");
  }
  return ok(undefined);
}

/** The receipt that the wallet's own wait returns, if it returns one in time. */
async function awaitSent(
  reader: Reader,
  entry: Entry,
  sent: TransactionResponse,
): Promise<Tracked<Option<TransactionReceipt>>> {
  const found = (receipt: TransactionReceipt | null | undefined) => ok(receipt ? some(receipt) : none());
  try {
    return found(await sent.wait(1, 15_000));
  } catch (error) {
    if (isError(error, "TRANSACTION_REPLACED") || isError(error, "CALL_EXCEPTION")) return found(error.receipt);
    if (isError(error, "TIMEOUT")) return ok(none());
    const receipt = await retryRead(() => locateReceipt(reader, entry));
    return receipt.kind === "some" ? ok(receipt) : refuse("RECEIPT_UNREADABLE", errorMessage(error));
  }
}

/** Sign exactly once. Browser wallets return their hash before ethers performs its first receipt lookup.
 * A refused step is an error to handle. A failed read before signing, a refusal in the wallet and a callback that
 * throws reject with their own error. */
export async function trackedOutcome({
  reader,
  intent,
  signer,
  progress,
  checkCurrent = () => ok(undefined),
  gasLimit,
  beforeSign,
  prepare,
}: {
  reader: Reader;
  intent: ReviewedStep;
  signer: Signer;
  progress: (p: Progress) => void;
  checkCurrent?: (scope: string) => Result<void, { code: "WALLET_CHANGED"; message: string }>;
  gasLimit?: bigint;
  beforeSign?: () => Promise<void>;
  prepare?: () => Promise<{ block: ReviewedStep["block"]; gasLimit: bigint; beforeSign(): Promise<void> }>;
}): Promise<Tracked<{ receipt: TransactionReceipt; evidence?: LaunchEvidence }>> {
  const { provider, manifest } = reader;
  const { call, ...review } = structuredClone(intent);
  const verified = await retryRead(() => journalScope(reader, review.account));
  if (verified.kind === "error") return verified;
  const scope = verified.value;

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
    if (creation || indexed) {
      const session = checkCurrent(scope);
      if (session.kind === "error") return session;
    }
    if (indexed && (!entry.terms || (manifest.executionVersion === 6) !== !!entry.terms.weights))
      return refuse("REVIEW_INCOMPLETE", "Missing strategy review.");
    const saved =
      creation || indexed
        ? await entriesBeforeSigning(
            provider,
            scope,
            manifest.executionVersion === 6 ? "strategy" : indexed ? "indexed" : "create",
          )
        : ok(await readEntries(provider, scope));
    if (saved.kind === "error") return refuse(saved.error.code, saved.error.message);
    const rows = saved.value;
    const existing =
      rows.find((row) => row.active === active) ??
      rows.find((row) => creation && row.step === "create" && !row.mined && sameAddress(row.target, entry.target)) ??
      rows.find((row) => row.id === entry.id) ??
      rows.find((row) => entry.intentId && row.intentId === entry.intentId && row.status === "confirmed");
    if (existing) {
      if (!sameAddress(existing.account, entry.account) || !sameAddress(existing.target, entry.target))
        return refuse("RECORD_MISMATCH", "The saved wallet operation does not match this review.");
      if (!existing.removedAt) {
        if (
          !sameAddress(await signer.getAddress(), entry.account) ||
          (await signer.provider?.getNetwork())?.chainId !== BigInt(manifest.chainId)
        )
          return refuse("WALLET_CHANGED", "Wallet changed. Prepare a fresh review.");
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
          return refuse("RECORD_MISMATCH", "The saved launch does not match this review.");
        const located = await retryRead(() => locateReceipt(reader, existing, signer.provider ?? undefined));
        if (located.kind === "some") {
          const receipt = located.value;
          const settled = await settle(reader, existing, receipt);
          if (settled.kind === "error") return settled;
          const { status, evidence } = settled.value;
          const sameApproval =
            !indexed &&
            existing.step === "approval" &&
            entry.step === "approval" &&
            existing.dataHash === entry.dataHash &&
            existing.value === entry.value;
          if (status === "confirmed" && (sameOperation || sameApproval)) {
            const session = checkCurrent(scope);
            if (session.kind === "error") return session;
            return ok({ receipt, evidence });
          }
          if (creation || existing.id === entry.id || status === "confirmed")
            return refuse("REVIEW_OUTDATED", "Previous transaction " + status + ". Prepare a fresh review.");
        } else {
          const repaired = await repairBeforeSigning(reader, existing);
          if (repaired.kind === "error") return repaired;
          if (!repaired.value) {
            const hash = lastHash(existing);
            const gap = await nonceGap(reader, existing, signer.provider ?? undefined);
            const message =
              `This step was submitted or is still unresolved. Account ${review.account}, step ${review.step}.` +
              (hash ? ` Saved transaction ${hash}.` : " No transaction hash was recorded.") +
              gap +
              " Check wallet activity before preparing another operation.";
            return refuse("UNRESOLVED", message, sameOperation ? existing : undefined);
          }
        }
      }
      // Retain the cancelled operation even when the user retries the exact review.
      if (existing.removedAt && existing.id === entry.id) entry.id = hashValue([entry.id, existing.removedAt]);
    }
    if (indexed) {
      const resolved = await resolveOpenSteps(reader, rows, entry, signer);
      if (resolved.kind === "error") return resolved;
    }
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
        return refuse("BUSY", "This step is already submitted or unresolved in another tab.");
      if (typeof indexedDB !== "undefined")
        return refuse("RECORD_UNAVAILABLE", "Transaction journal unavailable. Try again before signing.");
      if (typeof window !== "undefined")
        progress({
          stage: "validating",
          message:
            "Browser storage is unavailable. Keep this tab open and save the transaction hash after submitting; recovery across tabs or reloads is unavailable.",
        });
    }
    let signing = false;
    let sent: TransactionResponse | undefined;
    // Nothing was signed yet, so the same step may be claimed again.
    const release = async (code: StepFailure["code"], message: string) => {
      await saveEntry(provider, entry, "reject");
      return refuse(code, message);
    };
    // Losing the transport after a prompt is ambiguous. Never retry the send.
    const unknownOutcome = (reason: string) =>
      refuse(
        "OUTCOME_UNKNOWN",
        "Wallet submission outcome unknown. Check wallet activity before retrying. " + reason,
        entry,
      );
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
        return await release(
          "REVIEW_OUTDATED",
          "The wallet, deployment or review block changed, or this review expired. Review again.",
        );
      const current = await retryRead(() => journalScope(reader, entry.account));
      if (current.kind === "error") return await release(current.error.code, current.error.message);
      if (current.value !== scope) return await release("DEPLOYMENT_CHANGED", "The deployment changed. Review again.");
      await beforeSign?.();
      const session = checkCurrent(scope);
      if (session.kind === "error") return await release(session.error.code, session.error.message);
      signing = true;
      let submitted: string;
      if (signer instanceof JsonRpcSigner) submitted = await signer.sendUncheckedTransaction(tx);
      else {
        sent = await signer.sendTransaction(tx);
        submitted = sent.hash;
      }
      const recorded = appendHash(entry, submitted);
      if (recorded.kind === "error") return unknownOutcome(recorded.error.message);
      if (sent) entry.nonce = sent.nonce;
    } catch (error) {
      if (
        !signing ||
        isError(error, "ACTION_REJECTED") ||
        (error instanceof Object && "code" in error && error.code === 4001)
      ) {
        await saveEntry(provider, entry, "reject");
        return Promise.reject(error);
      }
      return unknownOutcome(errorMessage(error));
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

    const awaitReceipt = async (): Promise<Tracked<TransactionReceipt>> => {
      if (sent) {
        const waited = await awaitSent(reader, entry, sent);
        if (waited.kind === "error") return waited;
        if (waited.value.kind === "some") return ok(waited.value.value);
      }
      for (let i = 0; i < 30; i++) {
        if (i) await new Promise((resolve) => setTimeout(resolve, 2000));
        const receipt = await retryRead(() => locateReceipt(reader, entry, signer.provider ?? undefined));
        if (receipt.kind === "some") return ok(receipt.value);
        if (!i) {
          const gap = await nonceGap(reader, entry, signer.provider ?? undefined);
          if (gap) progress({ stage, hash, message: gap.trim() });
        }
      }
      return refuse("RECEIPT_PENDING", "Receipt is still pending.");
    };
    const settleMined = async (receipt: TransactionReceipt): Promise<Tracked<SettledStep>> => {
      if (receipt.hash !== hash) {
        const recorded = appendHash(entry, receipt.hash);
        if (recorded.kind === "error") return recorded;
        await saveEntry(provider, entry);
      }
      return settle(reader, entry, receipt);
    };
    let mined = false;
    let settled: Tracked<SettledStep>;
    try {
      const found = await awaitReceipt();
      mined = found.kind === "ok";
      settled = found.kind === "ok" ? await settleMined(found.value) : found;
    } catch (error) {
      settled = refuse("RECEIPT_UNREADABLE", errorMessage(error));
    }
    if (settled.kind === "error") {
      const message = settled.error.message + " Tracking continues. Check " + lastHash(entry) + " before retrying.";
      progress({ stage: mined ? "failed" : stage, hash: lastHash(entry), message });
      return refuse("UNCONFIRMED", message, entry);
    }
    const { status, evidence, receipt } = settled.value;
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
      return refuse("NOT_EXECUTED", message);
    }
    if (receipt.hash !== hash)
      progress({
        stage: "replaced",
        hash: receipt.hash,
        ...replacement,
        transactionStatus: "confirmed",
        message: "Wallet fee replacement confirmed the reviewed transaction.",
      });
    return ok({ receipt, evidence });
  };
  return (await withLock(active, prepareAndSubmit)) ?? refuse("BUSY", "This step is unresolved in another tab.");
}
