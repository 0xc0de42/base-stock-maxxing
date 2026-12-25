"use client";
import { ImagePlus } from "lucide-react";
import type { ReactNode } from "react";
import { Alert } from "@/src/ui";
import { bpsText } from "../create/bps";
import type { Ui } from "../shell/context";
import { Amount, amountText } from "../ui/Amount";
import { Field } from "../ui/Field";
import { IssueText } from "./IdentityStep";
import type { CombinedDraft, CombinedPolicy, DerivedLaunch, DraftIssue, PreparedLaunch, TokenAmount } from "./types";
import { issuesFor, reviewedLaunch, type ReviewFlow } from "./view";

export const tokenText = (value: TokenAmount, up = false) => <Amount raw={value.amount} token={value} up={up} />;

function Rows({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="divide-y divide-white/[0.06] text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4 py-2">
          <dt className="text-[#9BA19A]">{label}</dt>
          <dd className="max-w-[65%] break-words text-right font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PreparedRows({
  ui,
  prepared,
  symbols,
}: {
  ui: Ui;
  prepared: PreparedLaunch;
  symbols: { portfolio: string; community: string; quote: string };
}) {
  const rows: Array<[string, ReactNode]> = [
    [ui.t("combined.review.maxSpend"), tokenText(prepared.maxSpend, true)],
    [ui.t("combined.review.backing"), tokenText(prepared.estimatedBacking)],
    [ui.t("combined.review.shares", { portfolio: prepared.portfolio.symbol }), tokenText(prepared.shares.estimated)],
    [ui.t("combined.review.minimum"), tokenText(prepared.shares.minimum)],
    [ui.t("combined.review.tax"), `${bpsText(prepared.taxBps)}%`],
    [
      ui.t("combined.review.rewards"),
      ui.t("combined.review.rewardsValue", { portfolio: prepared.portfolio.symbol, quote: prepared.quote.symbol }),
    ],
    [
      ui.t("combined.review.claims"),
      ui.t("combined.review.claimsValue", { portfolio: symbols.portfolio, community: symbols.community }),
    ],
    ...(prepared.nativeFee.kind === "some"
      ? [[ui.t("combined.review.nativeFee"), tokenText(prepared.nativeFee.value)] as [string, ReactNode]]
      : []),
    [
      ui.t("combined.review.gas"),
      prepared.gas.kind === "some" ? tokenText(prepared.gas.value) : ui.t("combined.review.gasWallet"),
    ],
    ...(prepared.priceImpactBps.kind === "some"
      ? [[ui.t("combined.review.priceImpact"), `${bpsText(prepared.priceImpactBps.value)}%`] as [string, ReactNode]]
      : []),
    ...(prepared.refund.kind === "some"
      ? [[ui.t("combined.review.refund"), tokenText(prepared.refund.value)] as [string, ReactNode]]
      : []),
  ];
  return (
    <>
      <Rows rows={rows} />
      <div>
        <p className="text-xs text-[#9BA19A]">{ui.t("combined.review.purchases")}</p>
        <ul className="mt-1 divide-y divide-white/[0.06] text-sm">
          {prepared.assets.map((asset) => (
            <li key={asset.token.address} className="flex flex-wrap justify-between gap-x-3 py-2">
              <span>
                {asset.token.symbol}
                {asset.role === "stock" ? null : (
                  <span className="ml-2 text-xs text-[#7C827C]">
                    · {ui.t(asset.role === "community" ? "combined.review.community" : "combined.composition.quote")}
                  </span>
                )}
              </span>
              <span className="text-right font-mono text-xs text-[#9BA19A]">
                {tokenText(asset.estimated)}
                <span className="block">
                  {ui.t("combined.review.min", {
                    amount: amountText({ raw: asset.minimum.amount, token: asset.minimum }),
                  })}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </div>
      <p className="text-xs text-[#7C827C]">
        {ui.t("combined.review.expires", { time: new Date(prepared.expiresAtMs).toLocaleTimeString() })}
      </p>
      {prepared.diagnostics.kind === "some" ? (
        <details className="text-xs text-[#9BA19A]">
          <summary className="cursor-pointer">{ui.t("combined.review.diagnostics")}</summary>
          <dl className="mt-2 space-y-1">
            {prepared.diagnostics.value.map((item) => (
              <div key={item.label}>
                <dt className="inline">{item.label}: </dt>
                <dd className="inline break-all font-mono">{item.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </>
  );
}

/** The review shows the prepared launch, never an estimate rebuilt from form values. */
export function ReviewStep({
  ui,
  draft,
  patch,
  policy,
  derived,
  issues,
  flow,
  symbols,
}: {
  ui: Ui;
  draft: CombinedDraft;
  patch: (next: Partial<CombinedDraft>) => void;
  policy: CombinedPolicy;
  derived: DerivedLaunch;
  issues: readonly DraftIssue[];
  flow: ReviewFlow;
  symbols: { portfolio: string; community: string; quote: string };
}) {
  const prepared = reviewedLaunch(flow);
  const preview = draft.image.kind === "published" ? draft.image.preview : "";
  const fee = derived.fee.kind === "ok" ? `${bpsText(derived.fee.value.taxBps)}%` : "—";
  const inputs: Array<[string, ReactNode]> = [
    [ui.t("combined.review.portfolio"), symbols.portfolio],
    [ui.t("combined.review.community"), `${draft.name} · ${symbols.community}`],
    [ui.t("combined.review.market"), `${symbols.community} / ${symbols.quote}`],
    ...(prepared.kind === "none"
      ? [
          [
            ui.t("combined.review.maxSpend"),
            derived.funding.kind === "ok" ? tokenText(derived.funding.value, true) : "—",
          ] as [string, ReactNode],
          [ui.t("combined.review.tax"), fee] as [string, ReactNode],
        ]
      : []),
  ];
  const slippageText = draft.slippage.kind === "custom" ? draft.slippage.text : bpsText(policy.slippage.defaultBps);
  return (
    <div id="launch-summary" className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden border-2 border-dashed border-white/20">
          {preview ? (
            <img src={preview} alt="" className="h-full w-full object-cover" />
          ) : (
            <ImagePlus aria-hidden="true" className="h-5 w-5 text-[#9BA19A]" />
          )}
        </span>
        <div className="min-w-0">
          <p className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#9BA19A]">
            {ui.t("combined.review.summary")}
          </p>
          <p className="truncate text-xl font-black">
            {draft.name || "—"}{" "}
            <span className="font-mono text-sm text-[#9BA19A]">
              {symbols.community} · {symbols.portfolio}
            </span>
          </p>
        </div>
      </div>
      <Rows rows={inputs} />
      {prepared.kind === "some" ? <PreparedRows ui={ui} prepared={prepared.value} symbols={symbols} /> : null}
      <div className="space-y-1 text-xs leading-5 text-[#7C827C]">
        <p>{ui.t("combined.review.weights")}</p>
        <p>
          {ui.t("combined.review.closure")}
          {policy.closureDisclosure.kind === "some" ? ` ${policy.closureDisclosure.value}` : ""}
        </p>
        <p>{ui.t("combined.review.noGuarantee")}</p>
      </div>
      <details open={draft.slippage.kind === "custom"} className="text-sm">
        <summary className="cursor-pointer text-xs text-[#9BA19A]">{ui.t("combined.review.advanced")}</summary>
        <div className="mt-2 max-w-xs">
          <Field
            id="combined-slippage"
            label={ui.t("combined.review.slippage")}
            suffix="%"
            value={slippageText}
            hint={ui.t("combined.review.slippageHint", { pct: bpsText(policy.slippage.defaultBps) })}
            onChange={(text) => patch({ slippage: { kind: "custom", text } })}
          />
          {derived.slippageBps.kind === "error" && !issuesFor(issues, "slippage").length ? (
            <p className="mt-1 text-xs text-[#FF9AA6]">{derived.slippageBps.error}</p>
          ) : null}
          <IssueText issues={issuesFor(issues, "slippage")} />
        </div>
      </details>
      <ReviewNotice ui={ui} flow={flow} portfolio={symbols.portfolio} />
    </div>
  );
}

function ReviewNotice({ ui, flow, portfolio }: { ui: Ui; flow: ReviewFlow; portfolio: string }) {
  switch (flow.step) {
    case "wallet":
      return <Alert tone="info">{ui.t("combined.review.prepareHint")}</Alert>;
    case "blocked":
      return <Alert tone="warning">{ui.t("combined.review.blocked", { reason: flow.reason })}</Alert>;
    case "ready":
      return <p className="text-sm text-[#9BA19A]">{ui.t("combined.review.prepareHint")}</p>;
    case "prepared":
      return flow.approval === "required" ? (
        <Alert tone="info">{ui.t("combined.review.approval")}</Alert>
      ) : flow.notice.kind === "some" ? (
        <Alert tone="info">{flow.notice.value}</Alert>
      ) : null;
    case "stale":
      return <Alert tone="warning">{ui.t(`combined.review.stale.${flow.cause}`)}</Alert>;
    case "pending":
      return (
        <Alert tone="warning">
          {ui.t("combined.review.pending")}
          <span className="mt-1 block break-all font-mono text-xs">{flow.hash}</span>
        </Alert>
      );
    case "failed":
      return <Alert tone="danger">{flow.message}</Alert>;
    case "confirming":
    case "verifying":
      return (
        <p role="status" className="break-all text-sm text-[#9BA19A]">
          {flow.hash}
        </p>
      );
    case "verified":
      return <Alert tone="success">{ui.t("combined.review.verified", { portfolio })}</Alert>;
    case "preparing":
    case "approving":
    case "signing":
      return null;
  }
}
