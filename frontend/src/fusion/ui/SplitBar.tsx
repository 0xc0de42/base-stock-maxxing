"use client";

export function SplitBar({ parts }: { parts: Array<{ bps: number; className: string }> }) {
  return (
    <div
      aria-hidden="true"
      data-fusion-bar=""
      className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full bg-white/5"
    >
      {parts
        .filter((part) => part.bps > 0)
        .map((part, i) => (
          <div key={i} className={part.className} style={{ width: `${part.bps / 100}%` }} />
        ))}
    </div>
  );
}

export const SPLIT_COLORS = {
  dividends: "bg-warning",
  lp: "bg-violet",
  acc: "bg-accent",
  ret: "bg-up",
  creator: "bg-sand",
};
