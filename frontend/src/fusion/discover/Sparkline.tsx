"use client";
import { cx } from "../ui/classNames";

export function Sparkline({
  points,
  className,
}: {
  points?: number[];
  className?: string;
}) {
  if (!points || points.length < 2) return null;
  const w = 72;
  const h = 22;
  const lo = Math.min(...points);
  const span = Math.max(...points) - lo || 1;
  const d = points
    .map(
      (v, i) =>
        `${((i / (points.length - 1)) * w).toFixed(1)},${(h - 1 - ((v - lo) / span) * (h - 2)).toFixed(1)}`,
    )
    .join(" ");
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      preserveAspectRatio="none"
      className={cx("block overflow-visible", className)}
    >
      <polyline
        points={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="miter"
        strokeLinecap="square"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
