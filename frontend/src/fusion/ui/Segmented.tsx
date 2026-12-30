"use client";
import { cx } from "./classNames";
import { ACCENT_FILL, R_CTRL } from "./tokens";

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  small,
  disabled,
}: {
  value: T;
  /** `trade` marks the option that the Buy shortcut selects. */
  options: Array<{ id: T; label: string; trade?: "buy" }>;
  onChange: (next: T) => void;
  label: string;
  small?: boolean;
  disabled?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx("flex flex-wrap gap-1 border border-white/10 bg-black/40 p-1", R_CTRL)}
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          disabled={disabled}
          data-fusion-trade={option.trade}
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={cx(
            "disabled:opacity-40 flex-1 rounded-[calc(var(--fusion-radius-sm,9px)-2px)] font-semibold transition-colors",
            small ? "min-h-[32px] px-2 text-xs" : "min-h-[38px] px-3 text-sm",
            value === option.id ? ACCENT_FILL : "text-soft hover:text-white",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
