import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Event } from "ponder:registry";
import { BaseError } from "viem";
import { z } from "zod";
import { log, position } from "./creation.js";
import type { BindingClient } from "./deployment.js";

type Block = Pick<Event<"Local:block">["block"], "number" | "hash" | "gasUsed">;
const retained = position.extend({
  status: z.enum(["success", "reverted"]),
  from: log.shape.address,
  to: log.shape.address.nullable(),
  logs: z.array(log.extend(position.shape)),
  cumulativeGasUsed: z.bigint().nonnegative(),
});
type Unavailable = { code: "RECEIPT_UNAVAILABLE" };
export type ReceiptFailure = Unavailable | { code: "INVALID_RECEIPT" };

// Ponder stops for good when a handler throws, so one slow reply from a busy
// fork must not end the replay. Repeat only the read itself. Viem rejects with
// BaseError when a call fails. Any other exception means a malformed reply.
export async function readEvidence<T>(read: () => Promise<T>): Promise<Result<T, Unavailable>> {
  for (const wait of [0, 250, 1000]) {
    if (wait) await delay(wait);
    try {
      return ok(await read());
    } catch (cause) {
      if (!(cause instanceof BaseError)) break;
    }
  }
  return err({ code: "RECEIPT_UNAVAILABLE" });
}

// Local forks retain transactions and receipts even after state is pruned.
// Check every nonempty block against this independent evidence. This catches a
// truncated getLogs result, a dropped callback and a missing discovery log.
export async function blockReceipts(
  client: BindingClient,
  block: Block,
): Promise<Result<z.output<typeof retained>[], ReceiptFailure>> {
  if (block.gasUsed === 0n) return ok([]);
  const invalid = err({ code: "INVALID_RECEIPT" } as const);
  const header = await readEvidence(() => client.getBlock({ blockNumber: block.number }));
  if (header.kind === "error") return header;
  const { hash: headerHash, transactions, gasUsed } = header.value;
  if (headerHash !== block.hash || !transactions.length || gasUsed !== block.gasUsed) return invalid;
  const receipts: z.output<typeof retained>[] = [];
  let cursor = 0;
  for (const [i, hash] of transactions.entries()) {
    const response = await readEvidence(() => client.getTransactionReceipt({ hash }));
    if (response.kind === "error") return response;
    const parsed = retained.safeParse(response.value);
    if (!parsed.success) return invalid;
    const tx = parsed.data;
    if (
      tx.blockHash !== block.hash ||
      tx.blockNumber !== block.number ||
      tx.transactionHash !== hash ||
      tx.transactionIndex !== i ||
      (tx.status !== "success" && tx.logs.length)
    )
      return invalid;
    for (const entry of tx.logs) {
      if (
        entry.blockHash !== block.hash ||
        entry.blockNumber !== block.number ||
        entry.transactionHash !== hash ||
        entry.transactionIndex !== i ||
        entry.logIndex !== cursor++
      )
        return invalid;
    }
    receipts.push(tx);
  }
  if (receipts.at(-1)?.cumulativeGasUsed !== block.gasUsed) return invalid;
  return ok(receipts);
}
