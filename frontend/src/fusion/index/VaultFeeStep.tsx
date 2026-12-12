"use client";
import { useId } from "react";
import { bpsText } from "../create/bps";
import { displayUnits, formatUnits } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { SPLIT_COLORS } from "../ui/SplitBar";
import { ACCENT_TEXT, R_CTRL, TEXT_DANGER, TEXT_MUTED } from "../ui/tokens";
import { VAULT_FEE_LIMITS, vaultFeeBps, vaultFeeExample, type VaultFeeForm, type VaultFeeQuote } from "./vaultFees";

const EXAMPLE_GROSS = 100_000_000n;
/** Possible future programs, listed for information only. None is wired to the form or the launch. */
const STRATEGY_PREVIEWS = ["buyback", "revvy", "avantis", "lighter", "hyperliquid"] as const;

function PercentControl({ id, field, label, issue, step, value, onChange }: {
  id: string;
  field: keyof VaultFeeForm;
  label: string;
  issue: string;
  step: number;
  value: string;
  onChange: (next: string) => void;
}) {
  const { minBps, maxBps } = VAULT_FEE_LIMITS[field];
  const bps = vaultFeeBps(field, value);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <label htmlFor={id} className={cx("min-w-0 flex-1 basis-28 text-xs leading-5", TEXT_MUTED)}>{label}</label>
        <span className={cx("flex items-center gap-1 font-mono text-2xl font-black", ACCENT_TEXT)}>
          <input id={id} inputMode="decimal" autoComplete="off" maxLength={6} value={value}
            aria-invalid={bps.kind === "none"}
            onChange={event => onChange(event.target.value)}
            className={cx("h-11 w-[7ch] border border-white/15 bg-black/30 px-2 text-right tabular-nums", R_CTRL)} />
          <span aria-hidden="true">%</span>
        </span>
      </div>
      {/* Below lg, the inset keeps the slider's end clear of the floating back-to-top arrow. */}
      <div className="pr-8 lg:pr-0">
        <input type="range" aria-label={label} min={minBps / 100} max={maxBps / 100} step={step}
          value={(bps.kind === "some" ? bps.value : minBps) / 100}
          aria-valuetext={bps.kind === "some" ? `${bpsText(bps.value)}%` : issue}
          className="mt-1 block h-10 w-full cursor-pointer accent-[var(--fusion-accent,#D0FF00)] focus-visible:outline-offset-2"
          onChange={event => onChange(bpsText(Math.round(event.currentTarget.valueAsNumber * 100)))} />
        <div aria-hidden="true" className={cx("flex justify-between font-mono text-xs", TEXT_MUTED)}>
          <span>{bpsText(minBps)}%</span><span>{bpsText(maxBps)}%</span>
        </div>
      </div>
      {bps.kind === "none" ? <p role="alert" className={cx("mt-1 text-xs", TEXT_DANGER)}>{issue}</p> : null}
    </div>
  );
}

/** Entry and exit fees of a version 5 vault, and how the part left after the protocol share is divided. */
export function VaultFeeStep({ ui, form, onChange }: {
  ui: Ui;
  form: VaultFeeForm;
  onChange: (patch: Partial<VaultFeeForm>) => void;
}) {
  const id = useId();
  const accumulation = vaultFeeBps("acc", form.acc);
  const example = (field: "buyTax" | "sellTax") => {
    const rate = vaultFeeBps(field, form[field]);
    return rate.kind === "some" && accumulation.kind === "some"
      ? vaultFeeExample(rate.value, accumulation.value, EXAMPLE_GROSS) : undefined;
  };
  const examples = [example("buyTax"), example("sellTax")];
  const exampleRows: Array<{ label: string; value: (fee: VaultFeeQuote) => bigint; strong?: boolean }> = [
    { label: ui.t("vaultFee.total"), value: fee => fee.total, strong: true },
    { label: ui.t("vaultFee.protocol"), value: fee => fee.protocol },
    { label: ui.t("vaultFee.creator"), value: fee => fee.creator },
    { label: ui.t("vaultFee.accumulation"), value: fee => fee.accumulation },
    { label: ui.t("vaultFee.net"), value: fee => fee.gross - fee.total, strong: true },
  ];
  const destinations = accumulation.kind === "some" ? [
    { key: "acc" as const, bps: accumulation.value, label: ui.t("vaultFee.accumulation"), hint: ui.t("vaultFee.accumulationHint") },
    { key: "creator" as const, bps: 10_000 - accumulation.value, label: ui.t("vaultFee.creator"), hint: ui.t("vaultFee.creatorHint") },
  ] : [];

  return (
    <div className="min-w-0 space-y-5">
      <p className={cx("text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.scope")}</p>
      <div className="grid gap-5 sm:grid-cols-2">
        {(["buyTax", "sellTax"] as const).map(field => (
          <PercentControl key={field} id={`fusion-vault-${field}`} field={field} step={0.25}
            label={ui.t(`vaultFee.${field}`)} issue={ui.t("vaultFee.err.rate")}
            value={form[field]} onChange={value => onChange({ [field]: value })} />
        ))}
      </div>

      <div className={cx("border border-white/10 p-3", R_CTRL)}>
        <table className="w-full text-sm">
          <caption className={cx("pb-2 text-left text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.example")}</caption>
          <thead>
            <tr className={cx("text-xs", TEXT_MUTED)}>
              <td />
              <th scope="col" className="py-1 text-right font-semibold">{ui.t("vaultFee.exampleBuy")}</th>
              <th scope="col" className="py-1 pl-3 text-right font-semibold">{ui.t("vaultFee.exampleSell")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.06]">
            {exampleRows.map(({ label, value, strong }) => (
              <tr key={label}>
                <th scope="row" className={cx("py-1.5 text-left", strong ? "font-semibold" : cx("pl-3 font-normal", TEXT_MUTED))}>{label}</th>
                {examples.map((fee, side) => (
                  <td key={side} title={fee ? `${formatUnits(value(fee), 6)} USDC` : undefined}
                    className={cx("py-1.5 pl-3 text-right font-mono tabular-nums", strong && cx("font-bold", ACCENT_TEXT))}>
                    {fee ? displayUnits(value(fee), 6, 2) : "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <fieldset className="min-w-0 space-y-3" aria-describedby={`${id}-protocol`}>
        <legend className="text-sm font-bold">{ui.t("vaultFee.split")}</legend>
        <p id={`${id}-protocol`} className={cx("text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.protocolHint")}</p>
        <PercentControl id="fusion-vault-acc" field="acc" step={5}
          label={ui.t("vaultFee.accumulationShare")} issue={ui.t("vaultFee.err.accumulation")}
          value={form.acc} onChange={acc => onChange({ acc })} />
        {destinations.length ? (
          <ul className={cx("divide-y divide-white/10 border border-white/10", R_CTRL)}>
            {destinations.map(({ key, bps, label, hint }) => (
              <li key={key} className="flex items-start gap-3 px-3 py-2.5">
                <span aria-hidden="true" className={cx("mt-1 h-3 w-3 shrink-0", SPLIT_COLORS[key])} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{label}</span>
                  <span className={cx("mt-0.5 block text-xs leading-5", TEXT_MUTED)}>{hint}</span>
                </span>
                <span className="font-mono text-sm font-bold tabular-nums">{bpsText(bps)}%</span>
              </li>
            ))}
          </ul>
        ) : null}
      </fieldset>

      <section aria-labelledby={`${id}-strategies`} className="space-y-2 border-t border-white/10 pt-4">
        <h3 id={`${id}-strategies`} className="text-sm font-bold">{ui.t("vaultFee.strategy.title")}</h3>
        <p className={cx("text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.strategy.note")}</p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {STRATEGY_PREVIEWS.map(strategy => (
            <li key={strategy} className={cx("min-w-0 border border-dashed border-white/15 px-3 py-2.5 sm:last:col-span-2", R_CTRL)}>
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="text-sm font-semibold">{ui.t(`vaultFee.strategy.${strategy}.name`)}</span>
                <span className={cx("border border-white/15 px-1.5 text-[10px] font-semibold uppercase leading-4 tracking-wide", R_CTRL, TEXT_MUTED)}>
                  {ui.t("vaultFee.strategy.unavailable")}
                </span>
              </div>
              <p className={cx("mt-0.5 text-xs leading-5", TEXT_MUTED)}>{ui.t(`vaultFee.strategy.${strategy}.desc`)}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
