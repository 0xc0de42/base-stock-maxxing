import { err, ok, type Result } from "@fusion/catalog-contracts";
import { zeroAddress } from "viem";
import type { LocalEvent } from "./events.js";

export type VaultEvent = Extract<
  LocalEvent,
  { eventName: "Transfer" | "Closed" | "FeeCharged" | "CashReinvested" | "Deposited" | "Redeemed" }
>;
export type State = { supply: bigint; cashBalance: bigint | null; closed: boolean };
export type BalanceError = {
  code: "INVALID_VAULT_EVENT" | "INVALID_BALANCE" | "INVALID_SETTLEMENT" | "INCOMPLETE_VAULT";
};

// Supply and proportional cash move at the mint/burn. The later fee log
// contributes only its accumulation. V2 has no cash account.
export function transition(state: State, event: VaultEvent): Result<State, BalanceError> {
  const { supply, cashBalance, closed } = state;
  const invalid = err({ code: "INVALID_VAULT_EVENT" } as const);
  switch (event.eventName) {
    case "Transfer": {
      const { from, to, value } = event.args;
      const mint = from === zeroAddress;
      if (!mint && to !== zeroAddress) return ok(state);
      if (closed || !value || (mint && to === zeroAddress) || (!mint && value > supply)) return invalid;
      let cash = cashBalance;
      if (cash !== null && supply > 0n) {
        const product = cash * value;
        cash += mint ? (product + supply - 1n) / supply : -(product / supply);
      }
      return ok({ supply: mint ? supply + value : supply - value, closed, cashBalance: cash });
    }
    case "FeeCharged": {
      if (closed || cashBalance === null) return invalid;
      const { isDeposit, accumulationFee } = event.args;
      if (!supply && (isDeposit || accumulationFee)) return invalid;
      return ok({ ...state, cashBalance: cashBalance + accumulationFee });
    }
    case "CashReinvested": {
      const { spentQuote, proportionalShares } = event.args;
      if (closed || cashBalance === null || !spentQuote || spentQuote > cashBalance || proportionalShares > supply)
        return invalid;
      return ok({ ...state, cashBalance: cashBalance - spentQuote });
    }
    case "Closed":
      return closed || supply || cashBalance ? invalid : ok({ ...state, closed: true });
    case "Deposited":
      if (closed || !supply || (cashBalance !== null && !event.args.spentQuote)) return invalid;
      return ok(state);
    case "Redeemed":
      // V2 emits Closed inside _burnBacking, before its final Redeemed.
      if (cashBalance === null) {
        if (closed !== (supply === 0n) || !event.args.amounts.some((amount) => amount > 0n)) return invalid;
      } else if (closed || !event.args.receivedQuote) return invalid;
      return ok(state);
  }
}
