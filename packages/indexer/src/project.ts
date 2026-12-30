import { isDeepStrictEqual } from "node:util";
import type { Context, Event } from "ponder:registry";
import {
  eventLog,
  feeBalance,
  feeClaim,
  feeCredit,
  feeEscrow,
  nativeRegistration,
  recipientChange,
  settlement,
  vaultBinding,
} from "ponder:schema";
import { isAddressEqual, type Address } from "viem";
import { eventId, type RawLog } from "./creation.js";
import { type LocalEvent } from "./events.js";

export type Db = Context["db"];
export type Stream = { scopeId: string; generationId: string; streamId: string };
export type Position = {
  block: Event<"Local:block">["block"];
  transaction: Pick<Event<"FusionFactory:PortfolioCreated">["transaction"], "hash" | "transactionIndex">;
};
export type RawEvent = typeof eventLog.$inferSelect;

export function rawEvent(
  stream: Stream,
  sourceId: string,
  { block, transaction }: Position,
  entry: RawLog,
  kind: LocalEvent["eventName"],
): RawEvent {
  return {
    ...stream,
    sourceId,
    kind,
    eventId: eventId(stream.scopeId, block.hash, transaction.hash, entry),
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
    transactionHash: transaction.hash,
    transactionIndex: transaction.transactionIndex,
    emitter: entry.address,
    logIndex: entry.logIndex,
    topics: entry.topics,
    data: entry.data,
  };
}

// Ponder commits a callback returning normally. Throw at this boundary on a
// contradiction so it rolls the block back before a checkpoint is written.
export async function insertRaw(db: Db, stream: Stream, row: RawEvent): Promise<boolean> {
  const previous = await db.find(eventLog, { ...stream, eventId: row.eventId });
  if (previous) {
    if (!isDeepStrictEqual(previous, row)) throw new Error("CONFLICTING_EVENT");
    return false;
  }
  await db.insert(eventLog).values(row);
  return true;
}

type EscrowEvent = Extract<LocalEvent, { eventName: "Claimed" | "Credited" | "CreatorRecipientUpdated" }>;
async function applyEscrow(db: Db, stream: Stream, escrow: Address, id: Address, event: EscrowEvent) {
  const key = { ...stream, escrow };
  const binding = await db.find(feeEscrow, key);
  if (!binding) throw new Error("MISSING_ESCROW_BINDING");
  if (event.eventName === "CreatorRecipientUpdated") {
    const { previousRecipient, nextRecipient } = event.args;
    if (
      !isAddressEqual(previousRecipient, binding.creatorRecipient) ||
      isAddressEqual(nextRecipient, binding.vault) ||
      isAddressEqual(nextRecipient, escrow)
    )
      throw new Error("INVALID_RECIPIENT_CHANGE");
    await db.insert(recipientChange).values({ ...key, eventId: id, previousRecipient, nextRecipient });
    await db.update(feeEscrow, key).set({ creatorRecipient: nextRecipient });
    return;
  }
  const { recipient, currency, amount } = event.args;
  if (!isAddressEqual(currency, binding.settlementToken)) throw new Error("INVALID_CURRENCY");
  const balance = { ...key, recipient, currency };
  const current = await db.find(feeBalance, balance);
  const credited = current?.credited ?? 0n;
  const claimed = current?.claimed ?? 0n;
  const outstanding = current?.outstanding ?? 0n;
  const payment = { ...balance, eventId: id, amount };
  if (event.eventName === "Claimed") {
    if (!current || amount !== outstanding) throw new Error("INVALID_CLAIM");
    await db.insert(feeClaim).values({ ...payment, destination: event.args.destination });
    await db.update(feeBalance, balance).set({ claimed: claimed + amount, outstanding: 0n, lastEventId: id });
  } else {
    if (!isAddressEqual(recipient, binding.protocolRecipient) && !isAddressEqual(recipient, binding.creatorRecipient))
      throw new Error("INVALID_CREDIT");
    await db.insert(feeCredit).values(payment);
    const next = { credited: credited + amount, outstanding: outstanding + amount, lastEventId: id };
    await db
      .insert(feeBalance)
      .values({ ...balance, ...next, claimed })
      .onConflictDoUpdate(next);
  }
}

export async function applyEvent(db: Db, stream: Stream, raw: RawEvent, event: LocalEvent) {
  if (!(await insertRaw(db, stream, raw))) return;
  const { emitter, eventId } = raw;
  const kind = event.eventName;
  switch (kind) {
    case "PortfolioCreated":
      throw new Error("UNEXPECTED_CREATION");
    case "PortfolioLaunched":
      await db.insert(nativeRegistration).values({ ...stream, eventId, factory: emitter, ...event.args });
      return;
    case "Claimed":
    case "Credited":
    case "CreatorRecipientUpdated":
      await applyEscrow(db, stream, emitter, eventId, event);
      return;
    case "Transfer":
    case "Closed":
      return;
    case "Deposited":
    case "Redeemed":
    case "CashReinvested":
    case "FeeCharged":
      break;
    default: {
      const unexpected: never = kind;
      throw new Error(String(unexpected));
    }
  }
  const binding = await db.find(vaultBinding, { ...stream, vault: emitter });
  if (!binding || (binding.version === 2 && (kind === "CashReinvested" || kind === "FeeCharged")))
    throw new Error("INVALID_VAULT_EVENT");
  if (kind === "FeeCharged") return;
  const actor = event.eventName === "CashReinvested" ? event.args.operator : event.args.holder;
  const shares = event.eventName === "CashReinvested" ? event.args.proportionalShares : event.args.shares;
  const quote = event.eventName === "Redeemed" ? event.args.receivedQuote : event.args.spentQuote;
  const amounts = [...event.args.amounts];
  if ((binding.version === 5 && !quote) || amounts.length !== binding.assets.length)
    throw new Error("INVALID_SETTLEMENT");
  await db.insert(settlement).values({ ...stream, eventId, vault: emitter, kind, actor, shares, quote, amounts });
}
