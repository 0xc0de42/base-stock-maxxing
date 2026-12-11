"use client";
import { useState } from "react";
import { Input } from "@/src/ui";
import { bpsText } from "./bps";

export function PctInput({
  bps,
  label,
  disabled,
  onCommit,
}: {
  bps: number;
  label: string;
  disabled?: boolean;
  onCommit: (bps: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft.replace(",", "."));
    setDraft(null);
    if (draft.trim() !== "" && Number.isFinite(parsed))
      onCommit(Math.round(parsed * 100));
  };
  return (
    <Input
      aria-label={label}
      inputMode="decimal"
      autoComplete="off"
      disabled={disabled}
      value={draft ?? bpsText(bps)}
      onFocus={(event: { currentTarget: { select: () => void } }) =>
        event.currentTarget.select()
      }
      onChange={(event: { target: { value: string } }) =>
        setDraft(event.target.value)
      }
      onBlur={commit}
      onKeyDown={(event: { key: string; preventDefault: () => void }) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") setDraft(null);
      }}
      className="h-9 w-[4.5rem] px-2 text-right"
    />
  );
}
