import { err, ok, type Result } from "@fusion/catalog-contracts";

export interface Settlement {
  action: "Deposited" | "Redeemed" | "CashReinvested";
  emitter: string;
  holder: string;
  shares: bigint;
  amount: bigint;
}

interface Creation {
  vault: string;
  holder: string;
  shares: bigint;
  spent: bigint;
}

export function matchesSeed(creation: Creation, first: Settlement): boolean {
  return (
    first.action === "Deposited" &&
    creation.vault === first.emitter &&
    creation.holder === first.holder &&
    creation.shares > 0n &&
    creation.shares === first.shares &&
    creation.spent > 0n &&
    creation.spent === first.amount
  );
}

export interface Volume {
  direct: bigint;
  nested: bigint;
  internal: bigint;
}

// The caller supplies a complete, ordered transaction and the known vault
// identities for its emitters and holders. Every new fill replaces the nearest
// later settlement for that vault, including multiple fills in one transaction.
export function classifyTransaction<T extends Settlement>(
  trades: readonly T[],
  launches: ReadonlyMap<string, { factory: string }>,
): Result<{ trade: T; category: keyof Volume }[], { code: "INVALID_TRADE_HISTORY" }> {
  const later = new Map<string, Settlement>();
  const contributions: { trade: T; category: keyof Volume }[] = [];
  for (let i = trades.length - 1; i >= 0; i--) {
    const trade = trades[i];
    const { emitter, holder, action } = trade;
    const launch = launches.get(emitter);
    if (!launch) return err({ code: "INVALID_TRADE_HISTORY" });
    const owner = launches.get(holder);
    let category: keyof Volume;
    if (action === "CashReinvested") category = "internal";
    else if (!owner) category = "direct";
    else {
      const parent = later.get(holder);
      if (
        !parent ||
        owner.factory !== launch.factory ||
        !(parent.action === action || (parent.action === "CashReinvested" && action === "Deposited"))
      )
        return err({ code: "INVALID_TRADE_HISTORY" });
      category = parent.action === "CashReinvested" ? "internal" : "nested";
    }
    later.set(emitter, trade);
    contributions.push({ trade, category });
  }
  return ok(contributions);
}
