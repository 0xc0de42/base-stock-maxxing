import { none, some, type Option } from "@fusion/catalog-contracts";
import { isError, keccak256, type Provider, type TransactionReceipt, type TransactionResponse } from "ethers";
import { saveEntry, type Entry, type Reader } from "./journal";
import { sameAddress } from "./units";

function transient(error: unknown): boolean {
  if (isError(error, "TIMEOUT")) return true;
  if (isError(error, "SERVER_ERROR")) {
    const status = error.response?.statusCode;
    return status !== undefined && [408, 429, 502, 503, 504].includes(status);
  }
  if (error instanceof Error && error.name === "TimeoutError") return true;
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return ["ETIMEDOUT", "ECONNRESET", "RPC_TIMEOUT", "RPC_CAPACITY", "RPC_UNAVAILABLE"].includes(String(error.code));
}

/** Only retry reads. Leave verification failures and all wallet writes to the caller. */
export async function retryRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= 2 || !transient(error)) return Promise.reject(error);
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
}

function matchesCall(entry: Entry, tx: TransactionResponse): boolean {
  return (
    !!tx.to && sameAddress(tx.to, entry.target) && tx.value === entry.value && keccak256(tx.data) === entry.dataHash
  );
}

export function validNonce(nonce: number): boolean {
  return Number.isSafeInteger(nonce) && nonce >= 0;
}

async function canonicalReceipt({ provider }: Reader, hash: string): Promise<Option<TransactionReceipt>> {
  const receipt = await provider.getTransactionReceipt(hash);
  if (!receipt || receipt.hash !== hash) return none();
  const block = await provider.getBlock(receipt.blockNumber);
  const canonical = block?.number === receipt.blockNumber && block.hash === receipt.blockHash;
  return canonical ? some(receipt) : none();
}

/** The wallet may see a queued transaction before the app RPC does. Only an
 * authenticated original call can establish the nonce used to find replacements. */
async function submittedNonce(reader: Reader, entry: Entry, wallet?: Provider): Promise<Option<number>> {
  const hash = entry.hashes[0];
  if (!hash) return none();
  let tx = await reader.provider.getTransaction(hash);
  if (
    !tx &&
    wallet &&
    wallet !== reader.provider &&
    (await wallet.getNetwork()).chainId === BigInt(reader.manifest.chainId) &&
    (await wallet.getBlock(entry.block.number))?.hash === entry.block.hash
  )
    tx = await wallet.getTransaction(hash);
  if (
    tx &&
    tx.hash === hash &&
    sameAddress(tx.from, entry.account) &&
    tx.chainId === BigInt(reader.manifest.chainId) &&
    matchesCall(entry, tx) &&
    validNonce(tx.nonce)
  )
    return some(tx.nonce);
  return none();
}

/** The canonical receipt of a saved step or of the call that replaced it. None means that it wasn't found yet, which is
 * no proof that the step never ran. A failed read rejects with its own error. */
export async function locateReceipt(
  reader: Reader,
  entry: Entry,
  wallet?: Provider,
): Promise<Option<TransactionReceipt>> {
  const { provider } = reader;
  for (const hash of new Set(entry.hashes)) {
    const receipt = await canonicalReceipt(reader, hash);
    if (receipt.kind === "some") return receipt;
  }
  if (entry.nonce === undefined && entry.hashes.length) {
    const nonce = await submittedNonce(reader, entry, wallet);
    if (nonce.kind === "none") return none();
    entry.nonce = nonce.value;
    await saveEntry(provider, entry);
  }
  // With a lost send response, search past intervening calls, but never treat
  // an unrelated call at the hinted nonce as proof of cancellation.
  const first = entry.nonce ?? entry.nonceHint;
  if (first === undefined) return none();
  const latest = await provider.getTransactionCount(entry.account, "latest");
  if (latest <= first) return none();
  let low = entry.block.number;
  const head = await provider.getBlockNumber();
  const end = entry.nonce === undefined ? Math.min(latest, first + 32) : first + 1;
  for (let nonce = first; nonce < end; nonce++) {
    let high = head;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((await provider.getTransactionCount(entry.account, mid)) <= nonce) low = mid + 1;
      else high = mid;
    }
    const block = await provider.getBlock(low, true);
    const tx = block?.prefetchedTransactions.find((t) => t.nonce === nonce && sameAddress(t.from, entry.account));
    if (!tx || (entry.nonce === undefined && !matchesCall(entry, tx))) continue;
    const receipt = await canonicalReceipt(reader, tx.hash);
    if (receipt.kind === "some" && receipt.value.blockHash === block?.hash) return receipt;
  }
  return none();
}

/** What to add to a message when the step waits behind an earlier nonce, or an empty text. */
export async function nonceGap(reader: Reader, entry: Entry, wallet?: Provider): Promise<string> {
  if (entry.nonce === undefined) return "";
  const [latest, pending, walletPending] = await Promise.all([
    reader.provider.getTransactionCount(entry.account, "latest"),
    reader.provider.getTransactionCount(entry.account, "pending"),
    wallet && wallet !== reader.provider
      ? // expected: the wallet's own count is only an extra detail, and the message leaves it out when it is unknown.
        wallet.getTransactionCount(entry.account, "pending").catch(() => undefined)
      : undefined,
  ]);
  if (entry.nonce <= latest || entry.nonce <= pending) return "";
  return (
    ` Queued nonce ${entry.nonce}, next pending nonce ${pending}.` +
    (walletPending !== undefined && walletPending !== pending ? ` Wallet reports ${walletPending}.` : "")
  );
}
