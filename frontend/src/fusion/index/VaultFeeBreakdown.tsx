"use client";
import { formatTokenAmount } from "../live/units";
import messages from "../i18n.json";
import { Amount } from "../ui/Amount";
import type { IndexQuote } from "./types";
import type { VaultFeeQuote } from "./vaultFees";

const LABELS: Record<Exclude<IndexQuote["kind"], "redeemInKind">, { gross: string; fee: string; net: string }> = {
  create: { gross: "Estimated USDC spend (gross)", fee: "Buy fee", net: "Seed capital after fee" },
  deposit: { gross: "Estimated USDC spend (gross)", fee: "Buy fee", net: "Net into the vault" },
  redeem: { gross: "Estimated sale proceeds (gross)", fee: "Sell fee", net: "Estimated USDC to your wallet" },
};
const usdc = (amount: bigint) => <Amount raw={amount} token={{ symbol: "USDC", decimals: 6 }} />;

/** Child vaults charge their own fees inside the quoted route costs, so the breakdown alone would understate fees. */
export function NestedVaultFeeNote({ quote }: { quote: IndexQuote }) {
  if (!quote.rows.some((row) => row.route.kind === "index")) return null;
  const nested = quote.nestedFees,
    side = quote.kind === "redeem" ? "sell" : "buy";
  return (
    <>
      <p role="note" className="text-xs leading-5 text-[#9BA19A]">
        {quote.kind === "redeem"
          ? "This basket holds other vaults. Their own sell fees are included in the route costs and already taken out of the proceeds above."
          : "This basket holds other vaults. Their own buy fees are included in the route costs and already counted in the USDC spend above."}
        {nested
          ? " The fees listed above are only this vault's. The total below adds both and is not an extra charge."
          : " The fees listed are only this vault's."}
        {nested &&
          quote.kind === "redeem" &&
          " The effective percentage is measured against sale proceeds before child fees, while the estimated sale proceeds line above is after child fees."}
      </p>
      {nested && (
        <dl aria-label="Fees including child vaults" className="space-y-2 border border-white/[0.08] p-3 text-xs">
          <div className="flex justify-between gap-3">
            <dt className="text-[#9BA19A]">Child vault {side} fees</dt>
            <dd className="max-w-[65%] shrink-0 text-right font-mono tabular-nums [overflow-wrap:anywhere]">
              {usdc(nested.childTotal)}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="font-semibold">Total vault fees ({formatTokenAmount(nested.effectiveBps, 2)}% effective)</dt>
            <dd className="max-w-[65%] shrink-0 text-right font-mono font-bold tabular-nums [overflow-wrap:anywhere]">
              {usdc(nested.combinedTotal)}
            </dd>
          </div>
        </dl>
      )}
    </>
  );
}

const STRATEGY_DISCLOSURE = [
  "vaultFee.v6.weights",
  "vaultFee.v6.treasury",
  "vaultFee.v6.operator",
  "vaultFee.v6.finalExit",
] as const;
type StrategyDisclosureKey = (typeof STRATEGY_DISCLOSURE)[number];

/** Version 6 only. Separates the binding allocation from later operator actions and unverified remote positions. */
export function StrategyFeeDisclosure({
  t = (key) => messages.en[key],
}: {
  t?: (key: StrategyDisclosureKey) => string;
}) {
  return (
    <div role="note" className="space-y-2 text-xs leading-5 text-[#9BA19A]">
      {STRATEGY_DISCLOSURE.map((key) => (
        <p key={key}>{t(key)}</p>
      ))}
    </div>
  );
}

/**
 * Gross, fee and net amounts of a prepared fee vault quote. Nothing here is recomputed from form values.
 * A version 6 creator amount excludes the strategy credits, so each credit is listed, including zero ones.
 */
export function VaultFeeBreakdown({ kind, fees }: { kind: keyof typeof LABELS; fees: VaultFeeQuote }) {
  const label = LABELS[kind];
  const rows: Array<{ label: string; value: bigint; level: "total" | "fee" | "share" }> = [
    { label: label.gross, value: fees.gross, level: "total" },
    { label: label.fee, value: -fees.total, level: "fee" },
    { label: "Protocol share", value: fees.protocol, level: "share" },
    { label: "Creator", value: fees.creator, level: "share" },
    { label: "Basket accumulation", value: fees.accumulation, level: "share" },
    ...(fees.strategy
      ? [{ label: messages.en["vaultFee.mech.avantis.name"], value: fees.strategy.avantis, level: "share" as const }]
      : []),
    { label: label.net, value: fees.gross - fees.total, level: "total" },
  ];
  return (
    <dl aria-label="Fee breakdown" className="space-y-2 border border-white/[0.08] p-3 text-xs">
      {rows.map((row) => (
        <div key={row.label} className={`flex justify-between gap-3 ${row.level === "share" ? "pl-3" : ""}`}>
          <dt className={row.level === "total" ? "font-semibold" : "text-[#9BA19A]"}>{row.label}</dt>
          <dd
            className={`max-w-[65%] shrink-0 text-right font-mono tabular-nums [overflow-wrap:anywhere]${row.level === "total" ? "font-bold" : row.level === "share" ? "text-[#9BA19A]" : ""}`}
          >
            {usdc(row.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
