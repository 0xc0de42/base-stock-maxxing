import { err, ok, type Result } from "@fusion/catalog-contracts";
import { feeCharge, position, settlement, shareTransfer, vaultAsset, vaultBinding, vaultState } from "ponder:schema";
import { isAddressEqual, zeroAddress, type Address, type Hash } from "viem";
import type { Db, Stream } from "./project.js";
import { transition, type BalanceError, type VaultEvent } from "./vault-accounting.js";

type Key = Stream & { vault: Address };
type Applied = Result<void, BalanceError>;
type Binding = typeof vaultBinding.$inferSelect;

// Initialize before replaying the seed. Until the block commits none of the
// zero-valued transient state is visible outside this Ponder transaction.
export async function initializeBalances(db: Db, stream: Stream, binding: Binding): Promise<void> {
  const { vault, version, sourceId, creationEventId: lastEventId } = binding;
  const key = { ...stream, vault };
  await db
    .insert(vaultState)
    .values({ ...key, lastEventId, supply: 0n, closed: false, cashBalance: version === 5 ? 0n : null });
  for (const [assetIndex, asset] of binding.assets.entries()) {
    const child = version === 5 ? await db.find(vaultBinding, { ...stream, vault: asset }) : null;
    const childVault = child?.sourceId === sourceId ? child.vault : null;
    await db.insert(vaultAsset).values({ ...key, assetIndex, asset, childVault, collateral: 0n, lastEventId });
  }
}

type Transfer = Extract<VaultEvent, { eventName: "Transfer" }>["args"];

async function transfer(db: Db, key: Key, eventId: Hash, { from, to, value }: Transfer): Promise<Applied> {
  await db.insert(shareTransfer).values({ ...key, eventId, sender: from, recipient: to, shares: value });
  for (const holder of new Set([from, to])) {
    if (holder === zeroAddress) continue;
    const identity = { ...key, holder };
    const previous = await db.find(position, identity);
    // A new holder in a contiguous stream starts at zero, even when the
    // first transfer is a zero-value transfer.
    const before = previous?.balance ?? 0n;
    if (holder === from && before < value) return err({ code: "INVALID_BALANCE" });
    const balance = before + (holder === to ? value : 0n) - (holder === from ? value : 0n);
    const next = { balance, lastEventId: eventId };
    await db
      .insert(position)
      .values({ ...identity, ...next })
      .onConflictDoUpdate(next);
  }
  return ok(undefined);
}

type Settlement = Extract<VaultEvent, { eventName: "Deposited" | "Redeemed" | "CashReinvested" }>;

async function settle(db: Db, key: Key, eventId: Hash, event: Settlement, finalExit: boolean): Promise<Applied> {
  const binding = await db.find(vaultBinding, key);
  const amounts = [...event.args.amounts];
  if (!binding || amounts.length !== binding.assets.length) return err({ code: "INVALID_SETTLEMENT" });
  for (const [assetIndex, amount] of amounts.entries()) {
    const identity = { ...key, assetIndex };
    const previous = await db.find(vaultAsset, identity);
    if (!previous || !isAddressEqual(previous.asset, binding.assets[assetIndex]))
      return err({ code: "INCOMPLETE_VAULT" });
    const redemption = event.eventName === "Redeemed";
    const collateral = previous.collateral + (redemption ? -amount : amount);
    if ((!redemption && !amount) || collateral < 0n || (finalExit && collateral !== 0n))
      return err({ code: "INVALID_SETTLEMENT" });
    await db.update(vaultAsset, identity).set({ collateral, lastEventId: eventId });
  }
  const actor = event.eventName === "CashReinvested" ? event.args.operator : event.args.holder;
  const shares = event.eventName === "CashReinvested" ? event.args.proportionalShares : event.args.shares;
  const quote = event.eventName === "Redeemed" ? event.args.receivedQuote : event.args.spentQuote;
  await db.insert(settlement).values({ ...key, eventId, kind: event.eventName, actor, shares, quote, amounts });
  return ok(undefined);
}

export async function applyVault(db: Db, key: Key, eventId: Hash, event: VaultEvent): Promise<Applied> {
  const previous = await db.find(vaultState, key);
  if (!previous) return err({ code: "INCOMPLETE_VAULT" });
  const result = transition(previous, event);
  if (result.kind === "error") return result;
  const { supply, cashBalance, closed } = result.value;
  await db.update(vaultState, key).set({ supply, cashBalance, closed, lastEventId: eventId });
  switch (event.eventName) {
    case "Transfer":
      return transfer(db, key, eventId, event.args);
    case "Closed":
      return ok(undefined);
    case "FeeCharged":
      await db.insert(feeCharge).values({ ...key, eventId, ...event.args });
      return ok(undefined);
    case "CashReinvested":
    case "Deposited":
    case "Redeemed":
      return settle(db, key, eventId, event, supply === 0n);
  }
}
