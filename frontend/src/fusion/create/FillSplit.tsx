"use client";
import { useRef, type CSSProperties, type ReactNode } from "react";
import { Lock, X } from "lucide-react";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { R_CTRL } from "../ui/tokens";
import { bpsText, spreadBps } from "./bps";
import { PctInput } from "./PctInput";

const RANGE_STYLE: CSSProperties = {
  accentColor: "var(--fusion-accent, var(--fusion-accent, #D0FF00))",
};

const FILLER_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, currentColor 0 2px, transparent 2px 7px)",
};

/**
 * Split editor built around a filler: rows only ever change themselves. Raising a row takes from the filler, lowering
 * gives back to it. Dragging the filler down shares it out to the unlocked rows in their current proportions.
 */
export function FillSplit({
  ui,
  rows,
  values,
  onChange,
  fillerLabel,
  fillerHint,
  mustFill,
  locked,
  onToggleLock,
  onRemove,
  pinned,
}: {
  ui: Ui;
  /** `name` is the accessible name when the visible label is rich content. */
  rows: Array<{ id: string; label: ReactNode; swatch: string; name?: string }>;
  values: number[];
  onChange: (next: number[]) => void;
  fillerLabel: string;
  fillerHint?: string;
  mustFill?: boolean;
  locked?: ReadonlySet<string>;
  onToggleLock?: (id: string) => void;
  onRemove?: (id: string) => void;
  /** A fixed row set outside this editor (e.g. by a launch policy). It takes its share before the filler. */
  pinned?: { id: string; label: ReactNode; swatch: string; bps: number; note: string };
}) {
  const capacity = 10_000 - (pinned?.bps ?? 0);
  const used = values.reduce((sum, v) => sum + v, 0);
  const filler = Math.max(0, capacity - used);
  const lockedIdx = new Set(
    rows.flatMap((row, i) => (locked?.has(row.id) ? [i] : [])),
  );
  const setRow = (i: number, bps: number) =>
    onChange(
      values.map((v, j) =>
        j === i ? Math.max(0, Math.min(v + filler, Math.round(bps))) : v,
      ),
    );
  // Every tick of a filler drag is computed from the values at drag start, so rounding never compounds and rows don't wobble.
  const dragBase = useRef<number[] | null>(null);
  const setFiller = (bps: number) => {
    const base = dragBase.current ?? values;
    const baseFiller = Math.max(
      0,
      capacity - base.reduce((sum, v) => sum + v, 0),
    );
    onChange(
      spreadBps(
        base,
        baseFiller - Math.max(0, Math.min(capacity, Math.round(bps))),
        lockedIdx,
      ),
    );
  };
  const startDrag = () => {
    dragBase.current = values;
  };
  const endDrag = () => {
    dragBase.current = null;
  };
  const canSpread = filler > 0 && rows.some((_, i) => !lockedIdx.has(i));
  return (
    <div className="mt-3 space-y-3">
      <div
        aria-hidden="true"
        data-fusion-bar=""
        className="flex h-4 w-full overflow-hidden border border-white/15"
      >
        {pinned ? <span className={pinned.swatch} style={{ width: `${pinned.bps / 100}%` }} /> : null}
        {rows.map((row, i) => (
          <span
            key={row.id}
            className={row.swatch}
            style={{
              width: `${values[i] / 100}%`,
              transition: "width 120ms linear",
            }}
          />
        ))}
        <span
          className={mustFill ? "text-[#F0B90B]" : "text-[#7C827C]"}
          style={{
            ...FILLER_STYLE,
            width: `${filler / 100}%`,
            transition: "width 120ms linear",
          }}
        />
      </div>
      <ul className="divide-y divide-white/[0.06]">
        {pinned ? (
          <li data-fusion-pinned="" className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
            <span className="flex min-w-[8rem] flex-1 items-center gap-2">
              <span aria-hidden="true" className={cx("h-3 w-3 shrink-0", pinned.swatch)} />
              <span className="min-w-0">
                <span className="block break-words text-sm font-semibold">{pinned.label}</span>
                <span className="block text-xs leading-5 text-[#7C827C]">{pinned.note}</span>
              </span>
            </span>
            <span className="flex items-center gap-2 font-mono text-sm font-bold">
              <Lock aria-hidden="true" className="h-3.5 w-3.5 text-[#9BA19A]" />
              {bpsText(pinned.bps)}%
            </span>
          </li>
        ) : null}
        {rows.map((row, i) => {
          const isLocked = lockedIdx.has(i);
          const label = row.name ?? (typeof row.label === "string" ? row.label : row.id);
          return (
            <li
              key={row.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5"
            >
              <span className="flex min-w-[8rem] flex-1 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx("h-3 w-3 shrink-0", row.swatch)}
                />
                <span className="min-w-0 break-words text-sm font-semibold">
                  {row.label}
                </span>
              </span>
              <input
                type="range"
                aria-label={label}
                min={0}
                max={capacity}
                step={50}
                value={values[i]}
                disabled={isLocked}
                onChange={(event: { target: { value: string } }) =>
                  setRow(i, Number(event.target.value))
                }
                className="order-last w-full sm:order-none sm:w-40"
                style={RANGE_STYLE}
              />
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={`${label} −1%`}
                  disabled={isLocked || values[i] === 0}
                  onClick={() => setRow(i, values[i] - 100)}
                  className={cx(
                    "grid h-9 w-8 place-items-center border border-white/15 text-sm hover:border-white/30 disabled:opacity-40",
                    R_CTRL,
                  )}
                >
                  −
                </button>
                <PctInput
                  bps={values[i]}
                  label={`${label} %`}
                  disabled={isLocked}
                  onCommit={(bps) => setRow(i, bps)}
                />
                <button
                  type="button"
                  aria-label={`${label} +1%`}
                  disabled={isLocked || filler === 0}
                  onClick={() => setRow(i, values[i] + 100)}
                  className={cx(
                    "grid h-9 w-8 place-items-center border border-white/15 text-sm hover:border-white/30 disabled:opacity-40",
                    R_CTRL,
                  )}
                >
                  +
                </button>
                <span className="w-3 text-sm text-[#9BA19A]">%</span>
              </span>
              {onToggleLock ? (
                <button
                  type="button"
                  aria-pressed={isLocked}
                  aria-label={`${ui.t(isLocked ? "launch.unlock" : "launch.lock")}: ${label}`}
                  title={ui.t(isLocked ? "launch.unlock" : "launch.lock")}
                  onClick={() => onToggleLock(row.id)}
                  className={cx(
                    "grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30",
                    R_CTRL,
                  )}
                >
                  <Lock aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {onRemove ? (
                <button
                  type="button"
                  aria-label={`${ui.t("create.remove")}: ${label}`}
                  onClick={() => onRemove(row.id)}
                  className={cx(
                    "grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30",
                    R_CTRL,
                  )}
                >
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              ) : null}
            </li>
          );
        })}
        <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
          <span className="flex min-w-[8rem] flex-1 items-center gap-2">
            <span
              aria-hidden="true"
              className={cx(
                "h-3 w-3 shrink-0 border border-white/15",
                mustFill ? "text-[#F0B90B]" : "text-[#7C827C]",
              )}
              style={FILLER_STYLE}
            />
            <span className="min-w-0">
              <span
                className={cx(
                  "block text-sm font-semibold",
                  mustFill && filler > 0 ? "text-[#F0B90B]" : undefined,
                )}
              >
                {fillerLabel}
              </span>
              {fillerHint ? (
                <span className="block text-xs leading-5 text-[#7C827C]">
                  {fillerHint}
                </span>
              ) : null}
            </span>
          </span>
          <input
            type="range"
            aria-label={fillerLabel}
            min={0}
            max={capacity}
            step={50}
            value={filler}
            disabled={!rows.length}
            onPointerDown={startDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onBlur={endDrag}
            onChange={(event: { target: { value: string } }) =>
              setFiller(Number(event.target.value))
            }
            className="order-last w-full sm:order-none sm:w-40"
            style={RANGE_STYLE}
          />
          <span className="font-mono text-sm font-bold">
            {bpsText(filler)}%
          </span>
          {mustFill ? (
            <Button
              data-fusion-btn={filler > 0 ? "primary" : "secondary"}
              size="sm"
              variant={filler > 0 ? "default" : "outline"}
              disabled={!canSpread}
              onClick={() => setFiller(0)}
            >
              {ui.t("launch.weights.spread", { pct: `${bpsText(filler)}%` })}
            </Button>
          ) : null}
        </li>
      </ul>
    </div>
  );
}
