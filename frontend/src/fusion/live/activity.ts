import { logger } from "../../config/logger";
import { journalScope, type Reader } from "./journal";
import { recoverLaunchReceipt } from "./launchReceipt";
import type { Address, TransactionStatus } from "./types";
import { sameAddress } from "./units";

export interface SavedTransaction {
  hash: string;
  replacedHash?: string;
  marketToken?: string;
  kind: string;
  status: "pending" | "mined" | "reorged" | TransactionStatus;
  tracked?: boolean;
  at: number;
  block?: number;
}

export function validTransactions(value: unknown): SavedTransaction[] {
  return Array.isArray(value)
    ? value
        .filter(
          (v: SavedTransaction) =>
            v &&
            typeof v.hash === "string" &&
            /^0x[\da-f]{64}$/i.test(v.hash) &&
            typeof v.kind === "string" &&
            Number.isFinite(v.at) &&
            (v.marketToken === undefined ||
              (typeof v.marketToken === "string" && /^0x[\da-f]{40}$/i.test(v.marketToken))) &&
            (v.tracked === undefined || typeof v.tracked === "boolean") &&
            (v.replacedHash === undefined ||
              (typeof v.replacedHash === "string" && /^0x[\da-f]{64}$/i.test(v.replacedHash))) &&
            ["pending", "mined", "reorged", "confirmed", "reverted", "replaced", "cancelled"].includes(v.status),
        )
        .slice(0, 50)
    : [];
}

export function activityKey(scope: string) {
  return `fusion.live.v2:${scope}` as const;
}

const activityListeners = new Set<(key: ReturnType<typeof activityKey>) => void>();

/** localStorage does not emit a storage event in the tab that confirmed the receipt. */
export function subscribeActivity(listener: (key: ReturnType<typeof activityKey>) => void): () => void {
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
  };
}

function activityChanged(key: ReturnType<typeof activityKey>) {
  for (const listener of activityListeners) {
    try {
      listener(key);
    } catch (error) {
      logger.warn("activity.subscriber.failed", { error });
    }
  }
}

export function legacyActivityKey(chainId: number, factory: string, account: string) {
  return `fusion.live.v1:${chainId}:${factory.toLowerCase()}:${account.toLowerCase()}`;
}

function savedState(key: string): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return { ...saved };
  } catch {
    /* Invalid or unavailable browser storage. */
  }
  return {};
}

export function readActivity(key: string): SavedTransaction[] {
  return validTransactions(savedState(key).transactions);
}

/** Restore a failed presentation only from a terminal, journal-verified receipt in its original execution scope. */
export function recoveredActivity(
  key: ReturnType<typeof activityKey>,
  hash: string,
): (SavedTransaction & { status: TransactionStatus; block: number }) | undefined {
  const original = hash.toLowerCase();
  const row = readActivity(key).find(
    (item) => item.tracked && (item.hash.toLowerCase() === original || item.replacedHash?.toLowerCase() === original),
  );
  if (
    !row ||
    (row.status !== "confirmed" &&
      row.status !== "reverted" &&
      row.status !== "replaced" &&
      row.status !== "cancelled") ||
    row.block === undefined ||
    !Number.isSafeInteger(row.block) ||
    row.block < 0
  )
    return;
  return { ...row, status: row.status, block: row.block };
}

/** Persist under the execution captured before signing, even if the RPC or wallet has since changed. */
export function upsertActivity(
  key: ReturnType<typeof activityKey>,
  transaction: SavedTransaction,
  replacedHash?: string,
) {
  if (!validTransactions([transaction]).length) return;
  try {
    const saved = savedState(key);
    const previous = validTransactions(saved.transactions);
    const superseded = new Set([transaction.hash.toLowerCase(), replacedHash?.toLowerCase()]);
    const existing = previous.find((row) => superseded.has(row.hash.toLowerCase()));
    // A late presentation callback cannot downgrade canonical journal evidence.
    if (
      existing?.tracked &&
      !transaction.tracked &&
      existing.status !== "pending" &&
      existing.status !== transaction.status
    )
      return;
    const original = existing?.replacedHash ?? replacedHash ?? transaction.replacedHash;
    const entry = {
      ...transaction,
      marketToken: transaction.marketToken ?? existing?.marketToken,
      ...(!transaction.tracked && existing?.tracked && { block: existing.block }),
      ...(original && { replacedHash: original }),
      ...(existing?.tracked && { tracked: true }),
    };
    const transactions = [entry, ...previous.filter((row) => !superseded.has(row.hash.toLowerCase()))].slice(0, 50);
    localStorage.setItem(key, JSON.stringify({ ...saved, transactions }));
    activityChanged(key);
  } catch {
    /* Browser storage is optional. */
  }
}

/** A long-lived provider can start serving a different local fork between clicks or polls. */
export async function activityScope(reader: Reader, account: Address) {
  const [network, scope] = await Promise.all([reader.provider.getNetwork(), journalScope(reader, account)]);
  if (network.chainId !== BigInt(reader.manifest.chainId))
    throw new Error("The RPC network changed. Refresh and try again.");
  return scope;
}

export async function quickBuyScope(reader: Reader, account: Address, token: Address) {
  const scope = await activityScope(reader, account);
  for (const row of readActivity(activityKey(scope))) {
    if (row.status !== "pending" || !row.marketToken || !sameAddress(row.marketToken, token)) continue;
    const receipt = await reader.provider.getTransactionReceipt(row.hash);
    if (
      !receipt ||
      receipt.hash.toLowerCase() !== row.hash.toLowerCase() ||
      !sameAddress(receipt.from, account) ||
      (receipt.status !== 0 && receipt.status !== 1)
    )
      throw new Error("Previous Quick Buy transaction is awaiting confirmation: " + row.hash);
  }
  return scope;
}

/** Only canonical receipts may import v1 history. Unresolved v1 hashes never reserve a buy.
 * Journal-backed operations are restored by their own scoped recovery path. */
export async function reconcileActivity(reader: Reader, account: Address, scope: string) {
  const { manifest, provider } = reader;
  const factory = manifest.contracts.factory;
  const legacyKey = legacyActivityKey(manifest.chainId, factory, account);
  const key = activityKey(scope);
  const current = readActivity(key);
  const known = new Set(current.flatMap((row) => [row.hash.toLowerCase(), row.replacedHash?.toLowerCase()]));
  const pending = current.filter(
    (row) => !row.tracked && (row.status === "pending" || (row.kind === "create" && row.status === "mined")),
  );
  const legacy = readActivity(legacyKey).filter((row) => !row.tracked && !known.has(row.hash.toLowerCase()));
  const updates = await Promise.all(
    [...pending, ...legacy].map(async (row) => {
      try {
        const receipt = await provider.getTransactionReceipt(row.hash);
        if (
          !receipt ||
          receipt.hash.toLowerCase() !== row.hash.toLowerCase() ||
          !sameAddress(receipt.from, account) ||
          (receipt.status !== 0 && receipt.status !== 1) ||
          receipt.blockNumber < (manifest.deploymentBlock ?? 0)
        )
          return;
        const block = await provider.getBlock(receipt.blockNumber);
        if (!block?.hash || block.number !== receipt.blockNumber || block.hash !== receipt.blockHash) return;
        let status: SavedTransaction["status"] = receipt.status === 0 ? "reverted" : "confirmed";
        if (row.status === "cancelled" || row.status === "replaced") status = row.status;
        else if (row.kind === "create") {
          if (!receipt.to || !sameAddress(receipt.to, factory) || !("venue" in manifest)) return;
          if (receipt.status === 1) {
            try {
              await recoverLaunchReceipt({ manifest, provider }, receipt, account);
            } catch {
              status = "mined";
            } // Retry missing calldata, unavailable history, or mismatched receipt-block state.
          }
        }
        return { row, status, block: receipt.blockNumber };
      } catch {
        return;
      } // Retry on the next refresh.
    }),
  );
  if (!updates.length) return;
  if ((await activityScope(reader, account)) !== scope)
    throw new Error("The deployment changed during history recovery.");
  if (!updates.some(Boolean)) return;
  // A wallet callback can replace or complete a hash while the RPC reads are outstanding.
  const saved = savedState(key);
  const transactions = validTransactions(saved.transactions);
  const old = readActivity(legacyKey);
  for (const update of updates) {
    if (!update) continue;
    const { row, status, block } = update;
    const match = (item: SavedTransaction) =>
      item.hash === row.hash && item.kind === row.kind && item.status === row.status && !item.tracked;
    if (pending.includes(row)) {
      const existing = transactions.find(match);
      if (existing) Object.assign(existing, { status, block });
    } else if (
      old.some(match) &&
      !transactions.some((item) => item.hash === row.hash || item.replacedHash === row.hash)
    ) {
      transactions.push({ ...row, status, block });
    }
  }
  try {
    localStorage.setItem(
      key,
      JSON.stringify({ ...saved, transactions: transactions.sort((a, b) => b.at - a.at).slice(0, 50) }),
    );
    activityChanged(key);
  } catch {
    /* Browser storage is optional. */
  }
}

/** Resolve history on each wallet snapshot. An unavailable deployment must not hide wallet balances. */
export async function loadActivityKeys(readers: Reader[], account?: Address) {
  if (!account) return [];
  const results = await Promise.allSettled(
    readers.map(async (reader) => {
      const scope = await activityScope(reader, account);
      await reconcileActivity(reader, account, scope);
      return activityKey(scope);
    }),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}
