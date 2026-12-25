"use client";
import { bpsText } from "../create/bps";
import type { Ui } from "../shell/context";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { SecNo } from "../ui/SectionTitle";
import { R_CTRL } from "../ui/tokens";
import { IssueText } from "./IdentityStep";
import type { CombinedDraft, CombinedPolicy, DerivedLaunch, DraftIssue } from "./types";
import { issuesFor } from "./view";

/** One symmetric market fee. Presets, bounds and the example split all come from the launch policy. */
export function FeeStep({
  ui,
  draft,
  patch,
  policy,
  derived,
  issues,
  symbols,
}: {
  ui: Ui;
  draft: CombinedDraft;
  patch: (next: Partial<CombinedDraft>) => void;
  policy: CombinedPolicy;
  derived: DerivedLaunch;
  issues: readonly DraftIssue[];
  symbols: { community: string; quote: string; portfolio: string };
}) {
  const chosen =
    draft.fee.kind === "policy-default"
      ? policy.fee.defaultBps
      : draft.fee.kind === "preset"
        ? draft.fee.bps
        : undefined;
  const fee = derived.fee;
  const usd = (value: number) => ui.t("combined.fee.equivalent", { amount: ui.f.usd(value) });
  return (
    <div id="launch-fees" className="space-y-4">
      <h3 className="text-base font-bold leading-snug">
        <SecNo n={3} />
        {ui.t("combined.sec.fee")}
      </h3>
      <ChipRow<number | "custom">
        label={ui.t("combined.sec.fee")}
        value={draft.fee.kind === "custom" ? "custom" : (chosen ?? null)}
        options={[...policy.fee.presetsBps, "custom"]}
        format={(option) => (option === "custom" ? ui.t("combined.fee.custom") : `${bpsText(option)}%`)}
        onChange={(option) =>
          patch({
            fee:
              option === "custom"
                ? {
                    kind: "custom",
                    text: draft.fee.kind === "custom" ? draft.fee.text : bpsText(chosen ?? policy.fee.defaultBps),
                  }
                : { kind: "preset", bps: option },
          })
        }
      />
      {draft.fee.kind === "custom" ? (
        <div className="max-w-xs">
          <Field
            id="combined-fee"
            label={ui.t("combined.fee.customLabel")}
            suffix="%"
            value={draft.fee.text}
            hint={ui.t("combined.fee.range", { min: bpsText(policy.fee.minBps), max: bpsText(policy.fee.maxBps) })}
            onChange={(text) => patch({ fee: { kind: "custom", text } })}
          />
        </div>
      ) : null}
      <IssueText issues={issuesFor(issues, "fee")} />
      <p className="text-sm text-[#D4D4D4]">
        {ui.t("combined.fee.applies", { community: symbols.community, quote: symbols.quote })}
      </p>
      {fee.kind === "ok" ? (
        <div className={cx("border border-white/10 p-3", R_CTRL)}>
          <p className="text-xs text-[#9BA19A]">
            {ui.t("combined.fee.example", {
              volume: String(fee.value.exampleVolumeUsd),
              fee: bpsText(fee.value.taxBps),
            })}
          </p>
          <dl className="mt-2 divide-y divide-white/[0.06] text-sm">
            <div className="flex justify-between gap-4 py-2">
              <dt className="text-[#9BA19A]">{ui.t("combined.fee.protocol")}</dt>
              <dd className="font-mono">{usd(fee.value.protocolUsd)}</dd>
            </div>
            <div className="flex justify-between gap-4 py-2">
              <dt className="text-[#9BA19A]">{ui.t("combined.fee.portfolio", { portfolio: symbols.portfolio })}</dt>
              <dd className="font-mono">{usd(fee.value.portfolioUsd)}</dd>
            </div>
          </dl>
          <p className="mt-1 font-mono text-xs text-[#9BA19A]">
            {ui.t("combined.fee.paidIn", { quote: fee.value.rewardSymbol })}
          </p>
        </div>
      ) : issuesFor(issues, "fee").length ? null : (
        <p className="text-xs text-[#FF9AA6]">{fee.error}</p>
      )}
      <p className="text-xs leading-5 text-[#7C827C]">
        {ui.t("combined.fee.included", { portfolio: symbols.portfolio })}
      </p>
      <p className="text-xs leading-5 text-[#7C827C]">{ui.t("combined.fee.fixed")}</p>
    </div>
  );
}
