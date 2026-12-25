import { err, ok, type Result } from "@fusion/catalog-contracts";
import { hexlify, randomBytes, type AbstractProvider } from "ethers";
import { logger } from "../../config/logger";
import type { IndexDeployment } from "../index/types";
import { validWeights, type StrategyReview } from "./strategyReview";
import type { Address, BlockRef, TransactionStatus } from "./types";
import { hashValue } from "./units";

export interface Reader {
  manifest: IndexDeployment;
  provider: AbstractProvider;
}
export type Step = "create" | "approval" | "reset" | "deposit" | "redeem" | "redeemInKind";
export interface ReviewedStep {
  account: Address;
  review: string;
  step: Step;
  block: BlockRef;
  expiresAt: number;
  call: { to: Address; data: string; value: bigint };
  launch?: { share: Address; vault: Address };
  intentId?: string;
  strategy?: StrategyReview;
}
export type TrackingState = "unknown" | "pending" | "reorged" | TransactionStatus;
export interface Entry extends Omit<ReviewedStep, "call"> {
  id: string;
  scope: string;
  started: number;
  target: Address;
  dataHash: string;
  value: bigint;
  nonceHint?: number;
  nonce?: number;
  hashes: string[];
  status: TrackingState;
  revision?: string;
  removedAt?: BlockRef;
  active?: string;
  mined?: BlockRef;
  poolId?: string;
}

const hash = (x: unknown): x is string => typeof x === "string" && /^0x[\da-f]{64}$/i.test(x);
const address = (x: unknown): x is Address => typeof x === "string" && /^0x[\da-f]{40}$/i.test(x);
const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const uint = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;
const block = (x: unknown): x is BlockRef => record(x) && uint(x.number) && uint(x.timestamp) && hash(x.hash);
const steps = new Set<Step>(["create", "approval", "reset", "deposit", "redeem", "redeemInKind"]);
const states = ["unknown", "pending", "confirmed", "reorged", "reverted", "replaced", "cancelled"];
export function validEntry(x: unknown): x is Entry {
  return (
    record(x) &&
    hash(x.id) &&
    hash(x.scope) &&
    hash(x.review) &&
    hash(x.dataHash) &&
    address(x.account) &&
    address(x.target) &&
    uint(x.started) &&
    block(x.block) &&
    uint(x.expiresAt) &&
    typeof x.value === "bigint" &&
    x.value >= 0n &&
    typeof x.step === "string" &&
    Array.from(steps).some((v) => v === x.step) &&
    typeof x.status === "string" &&
    states.includes(x.status) &&
    (x.active === undefined || hash(x.active)) &&
    Array.isArray(x.hashes) &&
    x.hashes.every(hash) &&
    x.hashes.length <= 32 &&
    (x.nonce === undefined || uint(x.nonce)) &&
    (x.nonceHint === undefined || uint(x.nonceHint)) &&
    (x.revision === undefined || hash(x.revision)) &&
    (x.removedAt === undefined ||
      (block(x.removedAt) &&
        x.status === "cancelled" &&
        x.step === "approval" &&
        x.active === undefined &&
        x.mined === undefined)) &&
    (x.mined === undefined || block(x.mined)) &&
    (x.poolId === undefined || hash(x.poolId)) &&
    (x.launch === undefined || (record(x.launch) && address(x.launch.share) && address(x.launch.vault))) &&
    (x.intentId === undefined || (hash(x.intentId) && x.step === "create" && x.launch !== undefined)) &&
    (x.strategy === undefined ||
      (record(x.strategy) &&
        validWeights(x.strategy.weights) &&
        address(x.strategy.target) &&
        typeof x.strategy.maxUsdc === "bigint" &&
        (x.strategy.kind === "create"
          ? x.strategy.maxUsdc === 5_000_000n
          : x.strategy.kind === "deposit"
            ? x.strategy.maxUsdc > 0n
            : x.strategy.kind === "redeem" && x.strategy.maxUsdc === 0n) &&
        (x.step === "approval"
          ? x.strategy.kind !== "redeem"
          : x.step === x.strategy.kind && x.target === x.strategy.target) &&
        typeof x.strategy.gross === "bigint" &&
        x.strategy.gross > 0n &&
        typeof x.strategy.shares === "bigint" &&
        x.strategy.shares > 0n &&
        typeof x.strategy.childTotal === "bigint" &&
        x.strategy.childTotal >= 0n &&
        (x.strategy.settlement === undefined ||
          (record(x.strategy.settlement) && x.strategy.settlement.version === 1 && hash(x.strategy.settlement.hash))) &&
        hash(x.strategy.assetsHash) &&
        hash(x.strategy.feesHash) &&
        block(x.strategy.quoteBlock)))
  );
}

/** Why the saved operations of a wallet can't be told apart from those of another deployment. */
export interface ScopeFailure {
  code: "DEPLOYMENT_UNVERIFIED";
  message: string;
}

/** Fork resets can reuse the chain ID and every contract address. Include the canonical deployment block.
 * A failed read of that block still rejects with its own error. */
export async function journalScope(
  { manifest, provider }: Reader,
  account: Address,
): Promise<Result<string, ScopeFailure>> {
  const { chainId, contracts, settlementToken, deploymentBlock, executionVersion } = manifest;
  const anchor = deploymentBlock === undefined ? undefined : await provider.getBlock(deploymentBlock);
  if (deploymentBlock !== undefined && (!anchor?.hash || anchor.number !== deploymentBlock))
    return err({ code: "DEPLOYMENT_UNVERIFIED", message: "The RPC cannot verify this deployment block yet." });
  const identity = [
    chainId,
    contracts,
    settlementToken,
    deploymentBlock,
    anchor?.hash,
    executionVersion,
    manifest.issuanceModel,
    account.toLowerCase(),
  ];
  if (manifest.executionVersion === 6) identity.push(manifest.routeConfigHash, manifest.preview);
  return ok(hashValue(identity));
}

const table = "operations";
let database: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open("fusion.transaction-journal", 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(table, { keyPath: "id" });
        store.createIndex("byScope", "scope");
        // Only unresolved steps carry this key, including across tabs.
        store.createIndex("active", "active", { unique: true });
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Transaction journal is blocked."));
    });
    // expected: whoever opened the journal handles this error. Here it only lets the next call open it again.
    database.catch(() => {
      database = undefined;
    });
  }
  return database;
}

const fallback = new WeakMap<AbstractProvider, Map<string, Entry>>();
function memory(provider: AbstractProvider) {
  let entries = fallback.get(provider);
  if (!entries) {
    entries = new Map();
    fallback.set(provider, entries);
  }
  return entries;
}
/** Retain the display history plus all unresolved operations, regardless of age. */
function expired(entries: Iterable<Entry>, scope: string): Entry[] {
  return [...entries]
    .filter(
      (row) =>
        row.scope === scope &&
        (row.mined || row.removedAt) &&
        !row.active &&
        !(row.intentId && row.status === "confirmed"),
    )
    .sort((a, b) => b.started - a.started)
    .slice(50);
}
/** `UNAVAILABLE` carries what the browser reported, if it reported anything. */
type JournalIssue = { code: "DUPLICATE" | "STALE" } | { code: "UNAVAILABLE"; cause?: unknown };
type WriteMode = "claim" | "update" | "reject";

function blocksStrategyClaim(row: unknown): boolean {
  return !validEntry(row) || !row.strategy || (!row.mined && !row.removedAt);
}

/** Each successful write rotates the revision, including a new claim for a rejected review.
 * Legacy rows have no revision until their first update. */
function mayWrite(previous: unknown, entry: Entry, mode: WriteMode): boolean {
  if (previous === undefined) return mode !== "reject" && entry.revision === undefined;
  if (
    !validEntry(previous) ||
    previous.revision !== entry.revision ||
    previous.scope !== entry.scope ||
    previous.started !== entry.started ||
    previous.removedAt
  )
    return false;
  if (mode === "reject")
    return (
      !!previous.active &&
      previous.active === entry.active &&
      previous.status === "unknown" &&
      !previous.hashes.length &&
      !previous.mined
    );
  return previous.hashes.every((hash) => entry.hashes.includes(hash));
}

export async function saveEntry(
  provider: AbstractProvider,
  entry: Entry,
  mode: WriteMode = "update",
): Promise<Result<void, JournalIssue>> {
  const cache = memory(provider);
  const next = structuredClone({ ...entry, revision: hexlify(randomBytes(32)) });
  if (!validEntry(next)) return err({ code: "UNAVAILABLE" });
  if (typeof indexedDB === "undefined") {
    if (
      mode === "claim" &&
      [...cache.values()].some(
        (v) =>
          v.id === entry.id ||
          v.active === entry.active ||
          (next.strategy && v.scope === next.scope && blocksStrategyClaim(v)),
      )
    )
      return err({ code: "DUPLICATE" });
    if (mode !== "claim" && !mayWrite(cache.get(entry.id), entry, mode)) return err({ code: "STALE" });
    if (mode === "reject") cache.delete(entry.id);
    else cache.set(entry.id, next);
    for (const row of expired(cache.values(), entry.scope)) cache.delete(row.id);
    entry.revision = next.revision;
    return err({ code: "UNAVAILABLE" });
  }
  try {
    const db = await open();
    const result = await new Promise<Result<void, JournalIssue>>((resolve) => {
      const tx = db.transaction(table, "readwrite");
      const store = tx.objectStore(table);
      let issue: JournalIssue | undefined;
      const write = () => {
        if (mode === "reject") store.delete(entry.id);
        else store.put(next);
        if (next.mined || next.removedAt) {
          const rows = store.index("byScope").getAll(entry.scope);
          rows.onsuccess = () => {
            const values: unknown[] = rows.result;
            for (const row of expired(values.filter(validEntry), entry.scope)) store.delete(row.id);
          };
        }
      };
      if (mode === "claim" && next.strategy) {
        // Without Web Locks another tab can claim a different step during preparation.
        // Check the whole scope and insert in the same IndexedDB write transaction.
        const rows = store.index("byScope").getAll(next.scope);
        rows.onsuccess = () => {
          if (rows.result.some(blocksStrategyClaim)) issue = { code: "DUPLICATE" };
          else store.add(next);
        };
      } else if (mode === "claim") store.add(next);
      else {
        const current = store.get(entry.id);
        current.onsuccess = () => {
          if (mayWrite(current.result, entry, mode)) write();
          else issue = { code: "STALE" };
        };
      }
      tx.oncomplete = () => resolve(issue ? err(issue) : ok(undefined));
      tx.onabort = () =>
        resolve(
          err(tx.error?.name === "ConstraintError" ? { code: "DUPLICATE" } : { code: "UNAVAILABLE", cause: tx.error }),
        );
    });
    if (result.kind === "ok") entry.revision = next.revision;
    if (result.kind === "error" && result.error.code === "UNAVAILABLE" && mode === "update")
      cache.set(entry.id, structuredClone(entry));
    else cache.delete(entry.id);
    return result;
  } catch (cause) {
    if (mode === "update") cache.set(entry.id, structuredClone(entry));
    return err({ code: "UNAVAILABLE", cause });
  }
}

/** Everything the browser saved under this scope, unchecked. Without IndexedDB nothing was saved there. */
async function storedRows(scope: string): Promise<Result<unknown[], { cause: unknown }>> {
  if (typeof indexedDB === "undefined") return ok([]);
  try {
    const db = await open();
    return ok(
      await new Promise<unknown[]>((resolve, reject) => {
        const request = db.transaction(table, "readonly").objectStore(table).index("byScope").getAll(scope);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
    );
  } catch (cause) {
    return err({ cause });
  }
}

/** The stored operations plus those that this tab could only keep in memory, newest first. */
function withUnsaved(provider: AbstractProvider, scope: string, saved: Entry[]): Entry[] {
  const rows = new Map(saved.map((row) => [row.id, row]));
  for (const row of memory(provider).values()) {
    const stored = rows.get(row.id);
    if (row.scope === scope && (!stored || stored.revision === row.revision)) rows.set(row.id, structuredClone(row));
  }
  return [...rows.values()].sort((a, b) => b.started - a.started);
}

/** The operations to show or to check again. What can't be read is left out. A launch and a strategy step need
 * `entriesBeforeSigning`. For any other step the claim in `saveEntry` still refuses when the journal can't be opened. */
export async function readEntries(provider: AbstractProvider, scope: string): Promise<Entry[]> {
  const stored = await storedRows(scope);
  if (stored.kind === "error") {
    const { cause } = stored.error;
    logger.warn("journal.read.failed", { name: cause instanceof Error ? cause.name : "storage" });
    return withUnsaved(provider, scope, []);
  }
  const saved = stored.value.filter(validEntry).filter((row) => row.scope === scope);
  return withUnsaved(provider, scope, saved);
}

interface EntriesFailure {
  code: "RECORD_UNAVAILABLE";
  message: string;
  cause?: unknown;
}

/** The operations to check before a launch or a strategy step is signed. Refused when one that matters can't be read:
 * for a launch every saved launch, for a strategy step everything saved under this scope. */
export async function entriesBeforeSigning(
  provider: AbstractProvider,
  scope: string,
  next: "create" | "strategy",
): Promise<Result<Entry[], EntriesFailure>> {
  const unavailable = (cause?: unknown) =>
    err({
      code: "RECORD_UNAVAILABLE" as const,
      message: "Transaction journal unavailable. Try again before signing.",
      cause,
    });
  if (next === "strategy" && typeof window !== "undefined" && typeof indexedDB === "undefined") return unavailable();
  const stored = await storedRows(scope);
  if (stored.kind === "error") return unavailable(stored.error.cause);
  const saved: Entry[] = [];
  for (const row of stored.value) {
    if (validEntry(row) && row.scope === scope && (next !== "strategy" || row.strategy)) saved.push(row);
    else if (next === "strategy" || (record(row) && row.step === "create"))
      return unavailable(new Error("Invalid transaction record."));
  }
  return ok(withUnsaved(provider, scope, saved));
}
