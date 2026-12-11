import type { LiveBackend } from "./backend";
import { recoverLaunchReceipt } from "./launchReceipt";
import type { Progress, TransactionStatus } from "./types";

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
  return Array.isArray(value) ? value.filter((v: SavedTransaction) => v && typeof v.hash === "string"
    && /^0x[\da-f]{64}$/i.test(v.hash) && typeof v.kind === "string" && Number.isFinite(v.at)
    && (v.replacedHash === undefined || (typeof v.replacedHash === "string" && /^0x[\da-f]{64}$/i.test(v.replacedHash)))
    && ["pending", "mined", "reorged", "confirmed", "reverted", "replaced", "cancelled"].includes(v.status)).slice(0, 50) : [];
}

export function activityKey(chainId: number, factory: string, account?: string) {
  return `fusion.live.v1:${chainId}:${factory.toLowerCase()}:${account?.toLowerCase() || "public"}`;
}

function savedState(key: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch { /* Invalid or unavailable browser storage. */ }
  return {};
}

export function readActivity(key: string): SavedTransaction[] {
  return validTransactions(savedState(key).transactions);
}

/** Receipt callbacks can outlive the view that requested the signature. */
export function upsertActivity(chainId: number, factory: string, account: string, transaction: SavedTransaction, replacedHash?: string) {
  if (!validTransactions([transaction]).length) return;
  const key = activityKey(chainId, factory, account);
  try {
    const saved = savedState(key);
    const previous = validTransactions(saved.transactions);
    const superseded = new Set([transaction.hash.toLowerCase(), replacedHash?.toLowerCase()]);
    // The final fill callback can report just the mined hash after the fee replacement.
    const existing = previous.find(row => superseded.has(row.hash.toLowerCase()));
    // A late presentation callback cannot downgrade canonical journal evidence.
    if (existing?.tracked && !transaction.tracked && existing.status === "confirmed" &&
        (transaction.status === "pending" || transaction.status === "mined")) return;
    const original = existing?.replacedHash ?? replacedHash;
    const entry = { ...transaction, ...(original && { replacedHash: original }), ...(existing?.tracked && { tracked: true }) };
    const transactions = [entry, ...previous.filter(row => !superseded.has(row.hash.toLowerCase()))].slice(0, 50);
    localStorage.setItem(key, JSON.stringify({ ...saved, transactions }));
  } catch { /* Browser storage is optional. */ }
}

export function recordLaunchProgress(chainId: number, factory: string, account: string, kind: "create" | "approval", progress: Progress) {
  if (!progress.hash) return;
  // A successful receipt still needs the launch event and receipt-block backing checks.
  const status = kind === "create" && progress.transactionStatus === "confirmed" ? "mined" : progress.transactionStatus ?? "pending";
  upsertActivity(chainId, factory, account, { hash: progress.hash, kind, status, at: Date.now() }, progress.replacedHash);
}

export async function reconcileActivity(backend: LiveBackend, chainId: number, factory: string, account: string) {
  const key = activityKey(chainId, factory, account);
  const pending = readActivity(key).filter(row => !row.tracked && (row.status === "pending" || (row.kind === "create" && row.status === "mined")));
  if (!pending.length || backend.manifest.chainId !== chainId || backend.manifest.contracts.factory.toLowerCase() !== factory.toLowerCase()) return;
  try {
    if ((await backend.provider.getNetwork()).chainId !== BigInt(chainId)) return;
  } catch { return; }
  const updates = new Map<string, Pick<SavedTransaction, "status" | "block" | "kind">>();
  await Promise.all(pending.map(async row => {
    try {
      const receipt = await backend.provider.getTransactionReceipt(row.hash);
      if (!receipt || receipt.hash.toLowerCase() !== row.hash.toLowerCase() || receipt.from.toLowerCase() !== account.toLowerCase()
        || (receipt.status !== 0 && receipt.status !== 1)) return;
      let status: SavedTransaction["status"] = receipt.status === 0 ? "reverted" : "confirmed";
      if (row.kind === "create") {
        if (receipt.to?.toLowerCase() !== factory.toLowerCase()) return;
        if (receipt.status === 1) {
          try { await recoverLaunchReceipt(backend, receipt, account); }
          catch { status = "mined"; } // Retry missing calldata, unavailable history, or mismatched receipt-block state.
        }
      }
      updates.set(row.hash.toLowerCase(), { status, block: receipt.blockNumber, kind: row.kind });
    } catch { /* Retry on the next snapshot refresh. */ }
  }));
  if (!updates.size) return;
  try {
    const saved = savedState(key);
    // An in-flight wallet callback may have replaced or completed an entry during the RPC reads.
    const transactions = validTransactions(saved.transactions).map(row => {
      const update = updates.get(row.hash.toLowerCase());
      if (!update || update.kind !== row.kind || (row.status !== "pending" && row.status !== "mined")) return row;
      return { ...row, ...update };
    });
    localStorage.setItem(key, JSON.stringify({ ...saved, transactions }));
  } catch { /* Browser storage is optional. */ }
}
