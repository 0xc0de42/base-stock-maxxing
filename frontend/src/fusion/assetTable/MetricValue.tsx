"use client";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import type { AssetCell } from "./cells";

/** One metric: value and visible qualifiers, with the details in the title.
 * Dotted values carry qualifications, dimmed values are stale and a dash gives its reason in the title.
 * `inline` keeps qualifiers on the value's line (ticker); `stacked` puts them underneath (tables). */
export function MetricValue({
  cell,
  ui,
  className,
  layout = "stacked",
}: {
  cell: AssetCell;
  ui: Pick<Ui, "upText" | "downText">;
  className?: string;
  layout?: "stacked" | "inline";
}) {
  const box = layout === "inline" ? "inline-flex items-baseline gap-1.5 whitespace-nowrap" : "block";
  const qualifier =
    layout === "inline" ? "font-sans text-[10px]" : "block whitespace-normal font-sans text-[10px] leading-tight";
  if (cell.kind === "missing") {
    return (
      <span title={cell.title} className={cx(box, "font-mono text-[#9BA19A]", className)}>
        <span aria-hidden="true">—</span>
        <span className="sr-only">{cell.title}</span>
      </span>
    );
  }
  const tone =
    cell.tone === "up"
      ? ui.upText
      : cell.tone === "down"
        ? ui.downText
        : cell.tone === "flat"
          ? "text-[#9BA19A]"
          : undefined;
  return (
    <span title={cell.title} className={cx(box, "font-mono", tone, cell.stale && "opacity-60", className)}>
      <span className={cell.qualified ? "underline decoration-dotted underline-offset-4" : undefined}>{cell.text}</span>
      {cell.notes.length ? <span className={cx(qualifier, "text-[#9BA19A]")}>{cell.notes.join(" · ")}</span> : null}
    </span>
  );
}
