"use client";
import type { ReactNode } from "react";
import { Check, Clock, X } from "lucide-react";
import { cx } from "./classNames";
import { R_PANEL, TEXT_DANGER, TEXT_MUTED, TEXT_WARNING } from "./tokens";

/** One pattern for page-level loading, error, success and draft feedback. */
export function StateNotice({
  tone,
  title,
  body,
  action,
  live = "polite",
}: {
  tone: "info" | "success" | "warning" | "danger";
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  live?: "polite" | "assertive";
}) {
  const Icon = tone === "success" ? Check : tone === "info" ? Clock : X;
  const tones = {
    info: "border-white/20 text-[#D4D4D4]",
    success:
      "border-[var(--fusion-accent,#D0FF00)]/60 text-[var(--fusion-accent,#D0FF00)]",
    warning: cx("border-[#F0B90B]/60", TEXT_WARNING),
    danger: cx("border-[#F6465D]/60", TEXT_DANGER),
  };
  return (
    <div
      role={live === "assertive" ? "alert" : "status"}
      data-fusion-notice={tone}
      className={cx(
        R_PANEL,
        "flex flex-col gap-3 border-2 bg-[#0A0C0B] p-4 sm:flex-row sm:items-center sm:justify-between",
        tones[tone],
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0" />
        <div className="min-w-0">
          <p className="text-sm font-bold">{title}</p>
          {body ? (
            <p className={cx("mt-0.5 text-sm leading-6", TEXT_MUTED)}>{body}</p>
          ) : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
