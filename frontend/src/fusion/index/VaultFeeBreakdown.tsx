"use client";
import { formatTokenAmount } from "../live/units";
import type { Ui } from "../shell/context";
import { Amount } from "../ui/Amount";
import type { IndexQuote } from "./types";
import type { VaultFeeQuote } from "./vaultFees";

const LABELS: Record<Exclude<IndexQuote["kind"], "redeemInKind">, { gross: string; fee: string; net: string }> = {
  create: { gross: "fees.grossSpend", fee: "fees.buyFee", net: "fees.seed" },
  deposit: { gross: "fees.grossSpend", fee: "fees.buyFee", net: "fees.intoVault" },
  redeem: { gross: "fees.grossSale", fee: "fees.sellFee", net: "fees.toWallet" },
};
const usdc = (amount: bigint) => <Amount raw={amount} token={{ symbol: "USDC", decimals: 6 }} />;

/** Child vaults charge their own fees inside the quoted route costs, so the breakdown alone would understate fees. */
export function NestedVaultFeeNote({ t, quote }: { t: Ui["t"]; quote: IndexQuote }) {
  if (!quote.rows.some((row) => row.route.kind === "index")) return null;
  const nested = quote.nestedFees,
    selling = quote.kind === "redeem";
  const note = [
    selling ? "fees.nestedSell" : "fees.nestedBuy",
    nested ? "fees.nestedTotal" : "fees.nestedOnly",
    ...(nested && selling ? ["fees.nestedPercent"] : []),
  ];
  return (
    <>
      <p role="note" className="text-xs leading-5 text-muted">
        {note.map((key) => t(key)).join(" ")}
      </p>
      {nested && (
        <dl aria-label={t("fees.nestedLabel")} className="space-y-2 border border-white/[0.08] p-3 text-xs">
          <div className="flex justify-between gap-3">
            <dt className="text-muted">{t(selling ? "fees.childSell" : "fees.childBuy")}</dt>
            <dd className="max-w-[65%] shrink-0 text-right font-mono tabular-nums [overflow-wrap:anywhere]">
              {usdc(nested.childTotal)}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="font-semibold">{t("fees.combined", { pct: formatTokenAmount(nested.effectiveBps, 2) })}</dt>
            <dd className="max-w-[65%] shrink-0 text-right font-mono font-bold tabular-nums [overflow-wrap:anywhere]">
              {usdc(nested.combinedTotal)}
            </dd>
          </div>
        </dl>
      )}
    </>
  );
}

/**
 * Gross, fee and net amounts of a prepared fee vault quote. Nothing here is recomputed from form values.
 */
export function VaultFeeBreakdown({ t, kind, fees }: { t: Ui["t"]; kind: keyof typeof LABELS; fees: VaultFeeQuote }) {
  const label = LABELS[kind];
  const rows: Array<{ label: string; value: bigint; level: "total" | "fee" | "share" }> = [
    { label: t(label.gross), value: fees.gross, level: "total" },
    { label: t(label.fee), value: -fees.total, level: "fee" },
    { label: t("fees.protocol"), value: fees.protocol, level: "share" },
    { label: t("fees.creator"), value: fees.creator, level: "share" },
    { label: t("fees.accumulation"), value: fees.accumulation, level: "share" },
    { label: t(label.net), value: fees.gross - fees.total, level: "total" },
  ];
  return (
    <dl aria-label={t("fees.label")} className="space-y-2 border border-white/[0.08] p-3 text-xs">
      {rows.map((row) => (
        <div key={row.label} className={`flex justify-between gap-3 ${row.level === "share" ? "pl-3" : ""}`}>
          <dt className={row.level === "total" ? "font-semibold" : "text-muted"}>{row.label}</dt>
          <dd
            className={`max-w-[65%] shrink-0 text-right font-mono tabular-nums [overflow-wrap:anywhere]${row.level === "total" ? " font-bold" : row.level === "share" ? " text-muted" : ""}`}
          >
            {usdc(row.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
