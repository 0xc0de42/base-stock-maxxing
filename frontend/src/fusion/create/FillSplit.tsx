"use client";
import { useRef, type CSSProperties, type ReactNode } from "react";
import { Check, Lock, X } from "lucide-react";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { R_CTRL } from "../ui/tokens";
import { bpsText, evenBps, setRowBps, spreadBps } from "./bps";
import { PctInput } from "./PctInput";

const RANGE_STYLE: CSSProperties = {
  accentColor: "var(--fusion-accent, var(--fusion-accent, #D0FF00))",
};

const FILLER_STYLE: CSSProperties = {
  backgroundImage: "repeating-linear-gradient(-45deg, currentColor 0 2px, transparent 2px 7px)",
};

/**
 * Split editor whose rows always fit in 100%. Raising a row takes from what is unassigned, then from the other
 * unlocked rows in proportion. Lowering a row leaves the rest unassigned until it is spread or taken by another row.
 */
export function FillSplit({
  ui,
  rows,
  values,
  onChange,
  fillerLabel,
  fillerHint,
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
  locked?: ReadonlySet<string>;
  onToggleLock?: (id: string) => void;
  onRemove?: (id: string) => void;
  /** A fixed row set outside this editor (e.g. by a launch policy). It takes its share before the filler. */
  pinned?: { id: string; label: ReactNode; swatch: string; bps: number; note: string };
}) {
  const capacity = 10_000 - (pinned?.bps ?? 0);
  const used = values.reduce((sum, v) => sum + v, 0);
  const filler = Math.max(0, capacity - used);
  const lockedIdx = new Set(rows.flatMap((row, i) => (locked?.has(row.id) ? [i] : [])));
  // Every tick of a drag is computed from the values at drag start, so rounding never compounds, rows don't wobble,
  // and dragging back gives the other rows what they had.
  const dragBase = useRef<number[] | null>(null);
  const setRow = (i: number, bps: number) =>
    onChange(setRowBps(dragBase.current ?? values, i, bps, capacity, lockedIdx));
  const rowMax = (i: number) =>
    capacity - values.reduce((sum, v, j) => (j !== i && lockedIdx.has(j) ? sum + v : sum), 0);
  const even = evenBps(values, capacity, lockedIdx);
  const isEven = values.every((v, i) => v === even[i]);
  const startDrag = () => {
    dragBase.current = values;
  };
  const endDrag = () => {
    dragBase.current = null;
  };
  const canSpread = filler > 0 && rows.some((_, i) => !lockedIdx.has(i));
  return (
    <div className="mt-3 space-y-3">
      <div aria-hidden="true" data-fusion-bar="" className="flex h-4 w-full overflow-hidden border border-white/15">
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
          className="text-warning"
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
                <span className="block text-xs leading-5 text-dim">{pinned.note}</span>
              </span>
            </span>
            <span className="flex items-center gap-2 font-mono text-sm font-bold">
              <Lock aria-hidden="true" className="h-3.5 w-3.5 text-muted" />
              {bpsText(pinned.bps)}%
            </span>
          </li>
        ) : null}
        {rows.map((row, i) => {
          const isLocked = lockedIdx.has(i);
          const label = row.name ?? (typeof row.label === "string" ? row.label : row.id);
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
              <span className="flex min-w-[8rem] flex-1 items-center gap-2">
                <span aria-hidden="true" className={cx("h-3 w-3 shrink-0", row.swatch)} />
                <span className="min-w-0 break-words text-sm font-semibold">{row.label}</span>
              </span>
              <span className="order-last flex w-full items-center gap-3 sm:order-none sm:w-auto">
                <input
                  type="range"
                  aria-label={label}
                  min={0}
                  max={capacity}
                  step={50}
                  value={values[i]}
                  disabled={isLocked}
                  onPointerDown={startDrag}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  onBlur={endDrag}
                  onChange={(event: { target: { value: string } }) => setRow(i, Number(event.target.value))}
                  className="min-w-0 flex-1 sm:w-40 sm:flex-none"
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
                    disabled={isLocked || values[i] >= rowMax(i)}
                    onClick={() => setRow(i, values[i] + 100)}
                    className={cx(
                      "grid h-9 w-8 place-items-center border border-white/15 text-sm hover:border-white/30 disabled:opacity-40",
                      R_CTRL,
                    )}
                  >
                    +
                  </button>
                  <span className="w-3 text-sm text-muted">%</span>
                </span>
              </span>
              {onToggleLock ? (
                <button
                  type="button"
                  aria-pressed={isLocked}
                  aria-label={`${ui.t(isLocked ? "launch.unlock" : "launch.lock")}: ${label}`}
                  title={ui.t(isLocked ? "launch.unlock" : "launch.lock")}
                  onClick={() => onToggleLock(row.id)}
                  className={cx("grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30", R_CTRL)}
                >
                  <Lock aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {onRemove ? (
                <button
                  type="button"
                  aria-label={`${ui.t("create.remove")}: ${label}`}
                  onClick={() => onRemove(row.id)}
                  className={cx("grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30", R_CTRL)}
                >
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              ) : null}
            </li>
          );
        })}
        <li className="flex min-h-[56px] items-center justify-between gap-3 py-2.5">
          <span className="flex min-w-0 items-center gap-2">
            {filler > 0 ? (
              <span
                aria-hidden="true"
                className="h-3 w-3 shrink-0 border border-white/15 text-warning"
                style={FILLER_STYLE}
              />
            ) : (
              <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted" />
            )}
            <span className="min-w-0">
              <span className={cx("block text-sm font-semibold", filler > 0 ? "text-warning" : "text-muted")}>
                {filler > 0 ? `${fillerLabel} ${bpsText(filler)}%` : ui.t("launch.weights.full")}
              </span>
              {fillerHint && filler > 0 ? <span className="block text-xs leading-5 text-dim">{fillerHint}</span> : null}
            </span>
          </span>
          {/* One button in one place: it hands out what is left, then offers an even split. */}
          <Button
            data-fusion-btn={filler > 0 ? "primary" : "secondary"}
            size="sm"
            variant={filler > 0 ? "default" : "outline"}
            disabled={filler > 0 ? !canSpread : isEven}
            onClick={() => onChange(filler > 0 ? spreadBps(values, filler, lockedIdx) : even)}
          >
            {filler > 0 ? ui.t("launch.weights.spread", { pct: `${bpsText(filler)}%` }) : ui.t("launch.weights.even")}
          </Button>
        </li>
      </ul>
    </div>
  );
}
