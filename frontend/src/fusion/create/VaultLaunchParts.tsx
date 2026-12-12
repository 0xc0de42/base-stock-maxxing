"use client";
import { useState, type ReactNode } from "react";

/** Presentation pieces used only by the fee-vault (v5) launch wizard. */

export const VAULT_LAUNCH_STEP_KEYS = ["vaultLaunch.step.identity", "vaultLaunch.step.basket", "vaultLaunch.step.fee", "vaultLaunch.step.review"] as const;

/** Scoped to the v5 wizard: system type with normal-width headings. `.font-mono` keeps the skin's mono face. */
export const VAULT_LAUNCH_CSS =
  '[data-fusion-wizard="v5"]{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}[data-fusion-wizard="v5"] h2,[data-fusion-wizard="v5"] h3{font-family:inherit;font-stretch:normal!important}';

/** Collapses optional fields. Editing a value never closes the section under the user. */
export function OptionalFields({ summary, initiallyOpen, children }: { summary: string; initiallyOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details open={open} onToggle={(event: { currentTarget: { open: boolean } }) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-[#9BA19A]">{summary}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}
