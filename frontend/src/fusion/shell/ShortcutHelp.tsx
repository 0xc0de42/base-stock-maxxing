"use client";
import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Kbd } from "../ui/Kbd";
import { Segmented } from "../ui/Segmented";
import { TEXT_MUTED } from "../ui/tokens";
import type { Ui } from "./context";

const SHORTCUTS = [
  ["/", "search"],
  ["↑↓", "move"],
  ["M", "markets"],
  ["B", "buy"],
  ["F", "favorites"],
  ["H", "holdings"],
  ["L", "launch"],
  ["Esc", "back"],
] as const;

/** The key list, and the switch that turns the keys off. */
export function ShortcutHelp({
  t,
  enabled,
  onEnabled,
  onClose,
}: {
  t: Ui["t"];
  enabled: boolean;
  onEnabled: (next: boolean) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement | null>(null);
  // A modal dialog keeps focus inside, closes on Escape and returns focus by itself.
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      role="dialog"
      aria-label={t("keys.title")}
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && dialog.current?.close()}
      className="m-auto w-[min(92vw,720px)] border-2 border-white/80 bg-panel p-0 text-white backdrop:bg-black/70"
    >
      <div data-hz-band="" aria-hidden="true" />
      <div className="flex items-center justify-between gap-3 p-5 pb-4">
        <h2 className="text-2xl font-black leading-none">{t("keys.title")}</h2>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={() => dialog.current?.close()}
          className="grid h-10 w-10 shrink-0 place-items-center border-2 border-white/80 text-white"
        >
          <X aria-hidden="true" className="h-5 w-5" />
        </button>
      </div>
      <dl className="grid gap-x-8 px-5 sm:grid-cols-2">
        {SHORTCUTS.map(([key, action]) => (
          <div key={key} className="flex items-center gap-5 border-t border-white/[0.06] py-3">
            <dt className="w-14 shrink-0">
              <Kbd>{key}</Kbd>
            </dt>
            <dd>
              <span className="block text-lg font-bold leading-tight">{t(`keys.${action}`)}</span>
              <span className={`block text-sm ${TEXT_MUTED}`}>{t(`keys.${action}Hint`)}</span>
            </dd>
          </div>
        ))}
      </dl>
      <div data-fusion-split="" className="flex items-center justify-between gap-4 border-t border-white/[0.08] p-5">
        <span className="text-sm font-semibold">{t("keys.enabled")}</span>
        <div className="w-32">
          <Segmented
            small
            label={t("keys.enabled")}
            value={enabled ? "on" : "off"}
            onChange={(next) => onEnabled(next === "on")}
            options={[
              { id: "on", label: t("keys.on") },
              { id: "off", label: t("keys.off") },
            ]}
          />
        </div>
      </div>
    </dialog>
  );
}
