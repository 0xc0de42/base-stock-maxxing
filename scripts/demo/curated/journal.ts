import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress, keccak256, type JsonRpcProvider, type TransactionReceipt, type TransactionRequest } from "ethers";
import { z } from "zod";
import { addressSchema, err, hashSchema, ok, type Result } from "@fusion/catalog-contracts";
import { reviewRead } from "./read";
import { registration } from "./routes";
import { PresetProvider } from "../preset-provider";
import { hashValue } from "../../../frontend/src/fusion/live/units";

const units = z.string().regex(/^\d+$/);
const point = z.object({ number: z.int().nonnegative(), hash: hashSchema });
const terms = z.object({
  kind: z.enum(["approval", "create", "deposit", "redeem", "register"]),
  account: addressSchema, to: addressSchema, data: z.string().regex(/^0x[0-9a-f]+$/i),
  vault: addressSchema, shares: units, amount: units, beforeUsdc: units, beforeShares: units,
  review: z.unknown(), proof: hashSchema,
});
export type Terms = z.infer<typeof terms>;
const intent = terms.extend({ nonce: z.int().nonnegative(), start: point });
const operation = z.discriminatedUnion("state", [
  intent.extend({ state: z.literal("intent") }),
  intent.extend({ state: z.literal("sent"), hash: hashSchema }),
  intent.extend({ state: z.literal("confirmed"), hash: hashSchema, mined: point }),
]);
export type Operation = z.infer<typeof operation>;
export const runSchema = z.object({
  version: z.literal(1), identity: hashSchema, start: point, instance: hashSchema,
  baseline: z.array(addressSchema), registrations: z.record(z.string(), registration),
  routes: z.record(z.string(), z.object({ token: addressSchema, digest: hashSchema, block: z.int(), hash: hashSchema, route: z.unknown(),
    liquidity: z.literal("bidirectional_probe_passed").optional() })),
  exits: z.record(z.string(), z.object({ block: point, shares: units, proceeds: units })),
  operations: z.record(z.string(), operation),
});
export type Run = z.infer<typeof runSchema>;

export function save(file: string, value: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v, 2),
    { flush: true, mode: 0o600 });
  renameSync(file + ".tmp", file);
  const fd = openSync(dirname(file), "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function readRun(dir: string) {
  const file = join(dir, "run.json");
  if (!existsSync(file)) return undefined;
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  return runSchema.parse(value);
}

export function matchCall(op: Terms, tx: { from: string; to: string | null; data: string; value: bigint }) {
  return getAddress(tx.from) === getAddress(op.account) && !!tx.to && getAddress(tx.to) === getAddress(op.to)
    && tx.value === 0n && keccak256(tx.data) === keccak256(op.data);
}

export async function reconcile(rpc: JsonRpcProvider, op: Operation):
  Promise<Result<TransactionReceipt, "PENDING" | "CONFLICT" | "REVERTED">> {
  // Never query a remote archive for a local hash beyond the restored head.
  if (op.state === "confirmed" && op.mined.number > await rpc.getBlockNumber()) return err("CONFLICT");
  if (hashValue(op.review) !== op.proof || (await rpc.getBlock(op.start.number))?.hash !== op.start.hash)
    return err("CONFLICT");
  let hash = op.state === "intent" ? undefined : op.hash;
  if (!hash) {
    if (await rpc.getTransactionCount(op.account) <= op.nonce) return err("PENDING");
    const tip = await rpc.getBlockNumber();
    for (let n = op.start.number + 1; n <= tip; n++) {
      const block = await rpc.getBlock(n, true);
      const match = block?.prefetchedTransactions.find(tx =>
        tx.from.toLowerCase() === op.account.toLowerCase() && tx.nonce === op.nonce);
      if (match) { hash = match.hash; break; }
    }
  }
  if (!hash) return err("PENDING");
  const [tx, receipt] = await Promise.all([rpc.getTransaction(hash), rpc.getTransactionReceipt(hash)]);
  if (!tx || !receipt) return err("PENDING");
  if (tx.nonce !== op.nonce || !matchCall(op, tx) || receipt.blockNumber <= op.start.number ||
      (await rpc.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash ||
      (op.state === "confirmed" && (op.mined.hash !== receipt.blockHash || op.mined.number !== receipt.blockNumber)))
    return err("CONFLICT");
  return receipt.status === 1 ? ok(receipt) : err("REVERTED");
}

const outgoing = z.tuple([z.object({ from: addressSchema, to: addressSchema, data: z.string(),
  value: z.string().default("0x0"), nonce: z.string().optional() }).passthrough()]);

// Persist an intent at the actual RPC boundary. A rejected estimate or stale
// quote before this point has never reached eth_sendTransaction.
export class CollectionProvider extends PresetProvider {
  private armed?: { terms: Terms; record: (op: Operation) => void; instance: string };

  async authorize<T>(terms: Terms, instance: string, record: (op: Operation) => void, action: () => Promise<T>) {
    if (this.armed) throw new Error("Concurrent demo write");
    this.armed = { terms, record, instance };
    try { return await action(); } finally { this.armed = undefined; }
  }

  // The client also performs read-only checks immediately before signing
  // and after settlement. Never wrap execute() itself in the retry policy.
  override call(tx: TransactionRequest) {
    return reviewRead(() => super.call(tx));
  }

  override async send(method: string, params: unknown[] | Record<string, unknown>): Promise<unknown> {
    if (method !== "eth_sendTransaction") return super.send(method, params);
    const claim = this.armed;
    this.armed = undefined;
    if (!claim) throw new Error("Unclaimed demo transaction");
    const [tx] = outgoing.parse(params);
    if (!matchCall(claim.terms, { ...tx, value: BigInt(tx.value) })) throw new Error("Changed transaction");
    const [block, nonce, pending, meta] = await Promise.all([this.getBlock("latest"),
      this.getTransactionCount(tx.from), this.getTransactionCount(tx.from, "pending"), this.send("anvil_metadata", [])]);
    if (!block?.hash || nonce !== pending || (tx.nonce && BigInt(tx.nonce) !== BigInt(nonce)) ||
        z.object({ instanceId: hashSchema }).parse(meta).instanceId !== claim.instance)
      throw new Error("Wallet busy or deployment changed");
    const entry = { ...claim.terms, nonce, start: { number: block.number, hash: block.hash } };
    claim.record({ ...entry, state: "intent" });
    const hash = hashSchema.parse(await super.send(method, [{ ...tx, nonce: "0x" + nonce.toString(16) }]));
    claim.record({ ...entry, state: "sent", hash });
    return hash;
  }
}
