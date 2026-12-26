"use client";
import type { Option } from "@fusion/catalog-contracts";
import { useId, useState } from "react";
import { bpsText } from "../create/bps";
import { FillSplit } from "../create/FillSplit";
import { displayUnits, formatUnits } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { ACCENT_TEXT, R_CTRL, TEXT_DANGER, TEXT_MUTED } from "../ui/tokens";
import {
  DEFAULT_FEE_MIX,
  feeMechanismStatus,
  feeMixAmounts,
  feeMixSplit,
  toggleFeeMechanism,
  type FeeMechanismId,
  type FeeMix,
} from "./feeMechanisms";
import { FEE_MECHANISM_SWATCH, feeMechanismBadge, FeeMechanismPicker, feeMechanismName } from "./FeeMechanismPicker";
import { StrategyFeeDisclosure } from "./VaultFeeBreakdown";
import { VAULT_FEE_LIMITS, vaultFeeBps, vaultFeeExample, type VaultFeeForm, type VaultFeeRate } from "./vaultFees";

const EXAMPLE_GROSS = 100_000_000n;

function PercentControl({
  id,
  field,
  label,
  issue,
  step,
  value,
  onChange,
}: {
  id: string;
  field: VaultFeeRate;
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
        <label htmlFor={id} className={cx("min-w-0 flex-1 basis-28 text-xs leading-5", TEXT_MUTED)}>
          {label}
        </label>
        <span className={cx("flex items-center gap-1 font-mono text-2xl font-black", ACCENT_TEXT)}>
          <input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            maxLength={6}
            value={value}
            aria-invalid={bps.kind === "none"}
            onChange={(event) => onChange(event.target.value)}
            className={cx("h-11 w-[7ch] border border-white/15 bg-black/30 px-2 text-right tabular-nums", R_CTRL)}
          />
          <span aria-hidden="true">%</span>
        </span>
      </div>
      {/* Below lg, the inset keeps the slider's end clear of the floating back-to-top arrow. */}
      <div className="pr-8 lg:pr-0">
        <input
          type="range"
          aria-label={label}
          min={minBps / 100}
          max={maxBps / 100}
          step={step}
          value={(bps.kind === "some" ? bps.value : minBps) / 100}
          aria-valuetext={bps.kind === "some" ? `${bpsText(bps.value)}%` : issue}
          className="mt-1 block h-10 w-full cursor-pointer accent-[var(--fusion-accent,#D0FF00)] focus-visible:outline-offset-2"
          onChange={(event) => onChange(bpsText(Math.round(event.currentTarget.valueAsNumber * 100)))}
        />
        <div aria-hidden="true" className={cx("flex justify-between font-mono text-xs", TEXT_MUTED)}>
          <span>{bpsText(minBps)}%</span>
          <span>{bpsText(maxBps)}%</span>
        </div>
      </div>
      {bps.kind === "none" ? (
        <p role="alert" className={cx("mt-1 text-xs", TEXT_DANGER)}>
          {issue}
        </p>
      ) : null}
    </div>
  );
}

/** Entry and exit fees of a fee vault, and the creator's mix of mechanisms for the part left after the protocol share. */
export function VaultFeeStep({
  ui,
  form,
  executionVersion,
  onChange,
}: {
  ui: Ui;
  form: VaultFeeForm;
  executionVersion?: number;
  onChange: (patch: Partial<VaultFeeForm>) => void;
}) {
  const id = useId();
  // A restored selection the deployment cannot settle is dropped, which leaves its share unassigned.
  const mix: FeeMix = (form.feeMix ?? DEFAULT_FEE_MIX).filter(
    (entry) => feeMechanismStatus(entry.id, executionVersion) !== "unsupported",
  );
  const split = feeMixSplit(mix, executionVersion);
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const setMix = (feeMix: FeeMix) => onChange({ feeMix });
  const toggle = (mechanism: FeeMechanismId) => {
    if (feeMechanismStatus(mechanism, executionVersion) === "unsupported") return;
    setLocked((prev) => {
      const next = new Set(prev);
      next.delete(mechanism);
      return next;
    });
    setMix(toggleFeeMechanism(mix, mechanism));
  };

  const examples = (["buyTax", "sellTax"] as const).map((field) => {
    const rate = vaultFeeBps(field, form[field]);
    if (rate.kind === "none" || split.kind === "error") return undefined;
    const quote = vaultFeeExample(rate.value, split.value.weights ?? split.value.accumulationBps, EXAMPLE_GROSS);
    return { quote, byMechanism: feeMixAmounts(mix, quote) };
  });
  type Example = NonNullable<(typeof examples)[number]>;
  const exampleRows: Array<{
    key: string;
    label: string;
    note?: Option<string>;
    swatch?: string;
    value: (fee: Example) => bigint;
    strong?: boolean;
  }> = [
    { key: "total", label: ui.t("vaultFee.total"), value: (fee) => fee.quote.total, strong: true },
    { key: "protocol", label: ui.t("vaultFee.protocol"), value: (fee) => fee.quote.protocol },
    ...mix
      .filter((entry) => entry.bps > 0)
      .map((entry) => ({
        key: entry.id,
        label: feeMechanismName(ui, entry.id),
        note: feeMechanismBadge(ui, feeMechanismStatus(entry.id, executionVersion)),
        swatch: FEE_MECHANISM_SWATCH[entry.id],
        value: (fee: Example) => fee.byMechanism.get(entry.id) ?? 0n,
      })),
    { key: "net", label: ui.t("vaultFee.net"), value: (fee) => fee.quote.gross - fee.quote.total, strong: true },
  ];

  return (
    <div className="min-w-0 space-y-5">
      <p className={cx("text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.scope")}</p>
      <div className="grid gap-5 sm:grid-cols-2">
        {(["buyTax", "sellTax"] as const).map((field) => (
          <PercentControl
            key={field}
            id={`fusion-vault-${field}`}
            field={field}
            step={0.25}
            label={ui.t(`vaultFee.${field}`)}
            issue={ui.t("vaultFee.err.rate")}
            value={form[field]}
            onChange={(value) => onChange({ [field]: value })}
          />
        ))}
      </div>

      <fieldset className="min-w-0 space-y-3" aria-describedby={`${id}-protocol`}>
        <legend className="text-sm font-bold">{ui.t("vaultFee.split")}</legend>
        <p id={`${id}-protocol`} className={cx("text-xs leading-5", TEXT_MUTED)}>
          {ui.t("vaultFee.protocolHint")}
        </p>

        <section aria-labelledby={`${id}-pick`} className="space-y-2">
          <h3 id={`${id}-pick`} className="text-xs font-bold uppercase tracking-wide">
            {ui.t("vaultFee.mix.pick")}
          </h3>
          <p className={cx("text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.mix.pickHint")}</p>
          <FeeMechanismPicker
            ui={ui}
            selected={new Set(mix.map((entry) => entry.id))}
            executionVersion={executionVersion}
            onToggle={toggle}
          />
        </section>

        <section aria-labelledby={`${id}-weights`} className="border-t border-white/10 pt-4">
          <h3 id={`${id}-weights`} className="text-xs font-bold uppercase tracking-wide">
            {ui.t("vaultFee.mix.weights")}
          </h3>
          {mix.length ? (
            <FillSplit
              ui={ui}
              rows={mix.map((entry) => {
                const name = feeMechanismName(ui, entry.id);
                const status = feeMechanismStatus(entry.id, executionVersion);
                return {
                  id: entry.id,
                  name,
                  swatch: FEE_MECHANISM_SWATCH[entry.id],
                  label:
                    status === "preview" || status === "allocation" ? (
                      <>
                        <span className="block">{name}</span>
                        <span className={cx("block text-xs font-normal leading-5", TEXT_MUTED)}>
                          {ui.t(status === "preview" ? "vaultFee.mix.previewRow" : "vaultFee.v6.allocationRow")}
                        </span>
                      </>
                    ) : (
                      name
                    ),
                };
              })}
              values={mix.map((entry) => entry.bps)}
              onChange={(values) => setMix(mix.map((entry, i) => ({ ...entry, bps: values[i] ?? entry.bps })))}
              mustFill
              fillerLabel={ui.t("launch.weights.unassigned")}
              fillerHint={ui.t("vaultFee.mix.fillerHint")}
              locked={locked}
              onToggleLock={(key) =>
                setLocked((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(key)) next.add(key);
                  return next;
                })
              }
              onRemove={(key) => {
                const entry = mix.find((item) => item.id === key);
                if (entry) toggle(entry.id);
              }}
            />
          ) : (
            <p role="alert" className={cx("mt-2 text-xs", TEXT_DANGER)}>
              {ui.t("vaultFee.mix.empty")}
            </p>
          )}
          {split.kind === "ok" && split.value.previewBps > 0 ? (
            <p className={cx("mt-2 text-xs leading-5", TEXT_MUTED)}>
              {ui.t("vaultFee.mix.applied", {
                preview: `${bpsText(split.value.previewBps)}%`,
                acc: `${bpsText(split.value.accumulationBps)}%`,
                claim: `${bpsText(split.value.creatorClaimBps)}%`,
              })}
            </p>
          ) : null}
        </section>
        {executionVersion === 6 ? <StrategyFeeDisclosure t={(key) => ui.t(key)} /> : null}
      </fieldset>

      <div className={cx("border border-white/10 p-3", R_CTRL)}>
        <table className="w-full text-sm">
          <caption className={cx("pb-2 text-left text-xs leading-5", TEXT_MUTED)}>{ui.t("vaultFee.example")}</caption>
          <thead>
            <tr className={cx("text-xs", TEXT_MUTED)}>
              <td />
              <th scope="col" className="py-1 text-right font-semibold">
                {ui.t("vaultFee.exampleBuy")}
              </th>
              <th scope="col" className="py-1 pl-3 text-right font-semibold">
                {ui.t("vaultFee.exampleSell")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.06]">
            {exampleRows.map(({ key, label, note, swatch, value, strong }) => (
              <tr key={key}>
                <th
                  scope="row"
                  className={cx("py-1.5 text-left", strong ? "font-semibold" : cx("pl-3 font-normal", TEXT_MUTED))}
                >
                  <span className="flex items-center gap-2">
                    {swatch ? <span aria-hidden="true" className={cx("h-2 w-2 shrink-0", swatch)} /> : null}
                    <span>
                      {label}
                      {note?.kind === "some" ? (
                        <span className="ml-1.5 text-[10px] uppercase tracking-wide">· {note.value}</span>
                      ) : null}
                    </span>
                  </span>
                </th>
                {examples.map((fee, side) => (
                  <td
                    key={side}
                    title={fee ? `${formatUnits(value(fee), 6)} USDC` : undefined}
                    className={cx(
                      "py-1.5 pl-3 text-right font-mono tabular-nums",
                      strong && cx("font-bold", ACCENT_TEXT),
                    )}
                  >
                    {fee ? displayUnits(value(fee), 6, 2) : "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
