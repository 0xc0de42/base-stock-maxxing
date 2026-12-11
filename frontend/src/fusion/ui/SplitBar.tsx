"use client";

export function SplitBar({
  parts,
}: {
  parts: Array<{ bps: number; className: string }>;
}) {
  return (
    <div
      aria-hidden="true"
      data-fusion-bar=""
      className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full bg-white/5"
    >
      {parts
        .filter((part) => part.bps > 0)
        .map((part, i) => (
          <div
            key={i}
            className={part.className}
            style={{ width: `${part.bps / 100}%` }}
          />
        ))}
    </div>
  );
}

export const SPLIT_COLORS = {
  dividends: "bg-[#F0B90B]",
  lp: "bg-[#9C85FF]",
  acc: "bg-[var(--fusion-accent,#D0FF00)]",
  ret: "bg-[#2EBD85]",
  creator: "bg-[#C9CEC8]",
};
