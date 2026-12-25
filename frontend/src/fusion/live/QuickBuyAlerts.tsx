"use client";

import { useRef, useState } from "react";
import { copyText } from "../ui/copyText";
import type { SubmittedTransaction } from "./useListQuickBuy";

export { useListQuickBuy } from "./useListQuickBuy";

const statusText: Record<SubmittedTransaction["status"], string> = {
  submitted: "Submitted, waiting for confirmation",
  confirmed: "Confirmed",
  reverted: "Reverted",
  replaced: "Replaced with a different transaction",
  cancelled: "Cancelled",
  unknown: "Receipt unavailable",
  unverified: "Mined · Token delivery unverified",
};

function HashField({ hash }: { hash: string }) {
  const field = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  /** Without the clipboard, the visitor can copy the selected hash. */
  const selectHash = () => {
    const selection = window.getSelection();
    if (!selection || !field.current) return;
    const range = document.createRange();
    range.selectNodeContents(field.current);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  return (
    <div className="mt-2 flex items-start gap-2">
      <code
        ref={field}
        aria-label="Transaction hash"
        className="min-w-0 flex-1 select-all break-all font-mono text-xs text-neutral-300"
      >
        {hash}
      </code>
      <button
        type="button"
        aria-label="Copy transaction hash"
        className="text-xs underline"
        onClick={() => copyText(hash, { onCopied: () => setCopied(true), onRefused: selectHash })}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function QuickBuyAlerts({ alerts, dismiss }: { alerts: SubmittedTransaction[]; dismiss(id: string): void }) {
  if (!alerts.length) return null;
  return (
    <section
      aria-label="Transaction alerts"
      aria-live="polite"
      className="fixed bottom-20 right-3 z-[100] max-h-[42dvh] w-[min(23rem,calc(100vw-1.5rem))] space-y-2 overflow-y-auto sm:right-5"
    >
      {alerts.map((alert) => (
        <article
          key={alert.id}
          aria-label={alert.label}
          className="rounded-lg border border-white/25 bg-neutral-900 p-3 text-sm text-white shadow-lg"
        >
          <div className="flex justify-between gap-3">
            <strong>{alert.label}</strong>
            <button type="button" aria-label="Dismiss transaction alert" onClick={() => dismiss(alert.id)}>
              ×
            </button>
          </div>
          <p title={alert.spendExact}>
            {alert.spend} · {statusText[alert.status]}
          </p>
          <p title={alert.account} className="text-xs text-neutral-400">
            Wallet {alert.account.slice(0, 6)}…{alert.account.slice(-4)}
          </p>
          <HashField key={alert.hash} hash={alert.hash} />
          {alert.replacedHash && (
            <p className="mt-1 break-all text-xs text-neutral-400">Original hash {alert.replacedHash}</p>
          )}
        </article>
      ))}
    </section>
  );
}
