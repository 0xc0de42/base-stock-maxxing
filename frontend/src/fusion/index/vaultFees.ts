import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { CreateForm } from "../core";
import { bpsText } from "../create/bps";
import type { IndexClient } from "./client";
import { vaultFeeQuote } from "./feePolicy";
import type { IndexCreateInput, IndexQuote } from "./types";

/** Execution version 5 settles in USDC and charges its own entry and exit fees. Earlier versions charge none. */
export const isFeeVault = (client: Pick<IndexClient, "manifest"> | undefined) => client?.manifest.executionVersion === 5;

/** Lists cannot show a fee review, so they never buy from a fee vault factory directly. The vault page does. */
export const needsFeeReview = (client: Pick<IndexClient, "manifest"> | undefined, factory: string | undefined) => {
  const manifest = client?.manifest;
  if (!factory || manifest?.executionVersion !== 5) return false;
  return [manifest, ...(manifest.previousVaultDeployments ?? [])].some(entry =>
    entry?.contracts.factory.toLowerCase() === factory.toLowerCase());
};

/** The wizard keeps vault fees in its existing tax and accumulation fields. */
export type VaultFeeForm = Pick<CreateForm, "buyTax" | "sellTax" | "acc">;
export type VaultFeeInput = NonNullable<IndexCreateInput["fees"]>;
export type VaultFeeQuote = NonNullable<IndexQuote["fees"]>;

export const VAULT_FEE_DEFAULTS: VaultFeeForm = { buyTax: "2", sellTax: "2", acc: "70" };

/** The launch purchase is capped separately from subsequent user-entered buys. */
export const VAULT_FIRST_PURCHASE = { budgetUsdc: "5", slippagePercent: "1" } as const;

/** Input bounds in basis points. The vault contract enforces the same limits. */
export const VAULT_FEE_LIMITS: Record<keyof VaultFeeForm, { minBps: number; maxBps: number }> = {
  buyTax: { minBps: 100, maxBps: 1_000 },
  sellTax: { minBps: 100, maxBps: 1_000 },
  acc: { minBps: 0, maxBps: 10_000 },
};

/** A percentage with at most two decimals, inside the field's limits. */
export function vaultFeeBps(field: keyof VaultFeeForm, text: string): Option<number> {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return none();
  const bps = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  const { minBps, maxBps } = VAULT_FEE_LIMITS[field];
  return bps >= minBps && bps <= maxBps ? some(bps) : none();
}

export function vaultFeeInput(form: VaultFeeForm): Result<VaultFeeInput, "INVALID_VAULT_FEES"> {
  const deposit = vaultFeeBps("buyTax", form.buyTax);
  const withdrawal = vaultFeeBps("sellTax", form.sellTax);
  const accumulation = vaultFeeBps("acc", form.acc);
  if (deposit.kind === "none" || withdrawal.kind === "none" || accumulation.kind === "none") return err("INVALID_VAULT_FEES");
  return ok({ depositPercent: bpsText(deposit.value), withdrawalPercent: bpsText(withdrawal.value), accumulationPercent: bpsText(accumulation.value) });
}

/** Illustrates the launch settings on a round amount. Reviews always use the fees in the prepared quote. */
export function vaultFeeExample(rateBps: number, accumulationBps: number, gross: bigint): VaultFeeQuote {
  return vaultFeeQuote(gross, BigInt(rateBps) * 10_000n, BigInt(accumulationBps));
}
