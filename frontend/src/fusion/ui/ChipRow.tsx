"use client";
import { cx } from "./classNames";
import { R_CTRL } from "./tokens";

export function ChipRow<T extends string | number>({
  label,
  value,
  options,
  onChange,
  format,
}: {
  label: string;
  value: T | null;
  options: T[];
  onChange: (next: T) => void;
  format?: (option: T) => string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={String(option)}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cx(
            "h-9 min-w-[2.75rem] border border-white/15 px-3 font-mono text-sm hover:border-white/30",
            R_CTRL,
          )}
        >
          {format ? format(option) : String(option)}
        </button>
      ))}
    </div>
  );
}
