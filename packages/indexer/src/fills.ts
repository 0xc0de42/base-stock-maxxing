import { err, ok, type Result } from "@fusion/catalog-contracts";
import { isAddressEqual, zeroAddress, type Address } from "viem";
import type { LocalEvent } from "./events.js";
import type { State } from "./vault-accounting.js";

type Recipients = { protocolRecipient: Address; creatorRecipient: Address };
type EventRecord = { transactionIndex: number; event: LocalEvent };
export type VaultActivity = { escrow: Recipients | null; records: EventRecord[] };
export type FillError = { code: "INCOMPLETE_FILL" };

// Check one vault independently of interleaved calls to its children. A fill
// never crosses a transaction, even when there are several in the same block.
export function verifyFills(state: State, { records, escrow }: VaultActivity): Result<void, FillError> {
  const invalid = err({ code: "INCOMPLETE_FILL" } as const);
  if (state.closed !== (state.supply === 0n)) return invalid;
  const v5 = state.cashBalance !== null;
  const events = records.filter(({ event }) =>
    event.eventName === "Transfer"
      ? event.args.from === zeroAddress || event.args.to === zeroAddress
      : event.eventName !== "Claimed" && event.eventName !== "CashReinvested",
  );
  // The binding already reflects the last change of this block. Start at
  // the first recorded previous recipient when earlier credits also exist.
  const first = events.find(({ event }) => event.eventName === "CreatorRecipientUpdated")?.event;
  let creator =
    first?.eventName === "CreatorRecipientUpdated" ? first.args.previousRecipient : escrow?.creatorRecipient;
  let i = 0;
  let lastFill: "none" | "open" | "closed" = "none";
  while (i < events.length) {
    const { transactionIndex, event } = events[i++];
    if (event.eventName === "CreatorRecipientUpdated") {
      creator = event.args.nextRecipient;
      continue;
    }
    if (event.eventName !== "Transfer" || lastFill === "closed") return invalid;
    lastFill = "open";
    const mint = event.args.from === zeroAddress;
    const holder = mint ? event.args.to : event.args.from;
    const credits = [];
    while (i < events.length) {
      const credit = events[i].event;
      if (credit.eventName !== "Credited") break;
      credits.push(credit.args);
      i++;
    }
    const charge = events[i]?.event;
    if (v5) {
      if (charge?.eventName !== "FeeCharged" || charge.args.isDeposit !== mint || charge.args.holder !== holder)
        return invalid;
      const expected = [
        { recipient: escrow?.protocolRecipient, amount: charge.args.protocolFee },
        { recipient: creator, amount: charge.args.creatorFee },
      ].filter(({ amount }) => amount > 0n);
      if (credits.length !== expected.length) return invalid;
      for (const [index, { amount, recipient }] of expected.entries()) {
        if (!recipient || !isAddressEqual(credits[index].recipient, recipient) || credits[index].amount !== amount)
          return invalid;
      }
      i++;
    } else if (credits.length) return invalid;
    // IndexVault emits Closed before Redeemed. ClankerVault emits it after.
    if (!v5 && !mint && events[i]?.event.eventName === "Closed") {
      lastFill = "closed";
      i++;
    }
    const fill = events[i++]?.event;
    if (
      (fill?.eventName !== "Deposited" && fill?.eventName !== "Redeemed") ||
      (fill.eventName === "Deposited") !== mint ||
      fill.args.holder !== holder ||
      fill.args.shares !== event.args.value
    )
      return invalid;
    if (charge?.eventName === "FeeCharged") {
      const gross =
        fill.eventName === "Deposited" ? fill.args.spentQuote : fill.args.receivedQuote + charge.args.totalFee;
      if (gross !== charge.args.gross) return invalid;
    }
    if (v5 && !mint && events[i]?.event.eventName === "Closed") {
      lastFill = "closed";
      i++;
    }
    if (events[i - 1].transactionIndex !== transactionIndex) return invalid;
  }
  return lastFill !== "none" && (lastFill === "closed") !== state.closed ? invalid : ok(undefined);
}
