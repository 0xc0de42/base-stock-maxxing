"use client";
import { useState, type ReactNode } from "react";

/** Presentation pieces used only by the fee-vault (v5) launch wizard. */

export const VAULT_LAUNCH_STEP_KEYS = [
  "vaultLaunch.step.identity",
  "vaultLaunch.step.basket",
  "vaultLaunch.step.fee",
  "vaultLaunch.step.review",
] as const;

/** Collapses optional fields. Editing a value never closes the section under the user. */
export function OptionalFields({
  summary,
  initiallyOpen,
  children,
}: {
  summary: string;
  initiallyOpen: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details open={open} onToggle={(event: { currentTarget: { open: boolean } }) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-[#9BA19A]">{summary}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}
