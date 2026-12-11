"use client";
import { Input } from "@/src/ui";
import { cx } from "./classNames";
import { TEXT_MUTED } from "./tokens";

export function Field({
  id,
  label,
  hint,
  suffix,
  value,
  onChange,
  inputMode = "decimal",
  maxLength,
}: {
  id: string;
  label: string;
  hint?: string;
  suffix?: string;
  value: string;
  onChange: (next: string) => void;
  inputMode?: "decimal" | "numeric" | "text";
  maxLength?: number;
}) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className={cx("text-xs", TEXT_MUTED)}>
        {label}
      </label>
      <div className="mt-1 flex items-center gap-2">
        <Input
          id={id}
          inputMode={inputMode}
          autoComplete="off"
          value={value}
          maxLength={maxLength}
          onChange={(event) => onChange(event.target.value)}
        />
        {suffix ? (
          <span className="shrink-0 text-sm font-semibold text-[#D4D4D4]">
            {suffix}
          </span>
        ) : null}
      </div>
      {hint ? (
        <p className={cx("mt-1 text-xs leading-5", TEXT_MUTED)}>{hint}</p>
      ) : null}
    </div>
  );
}
