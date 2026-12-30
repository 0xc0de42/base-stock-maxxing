"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Scope } from "../discover/scope";
import { readSaved, saveText } from "./storage";

const ENABLED_KEY = "fusion.shortcuts";
const FIELD = "input,textarea,select,[contenteditable='true']";

export interface ShortcutActions {
  launch: () => void;
  /** Opens the home page at its market list. */
  markets: () => void;
  /** Opens the home page's market list with one of its tabs selected. */
  showScope: (scope: Scope) => void;
  /** Leaves an opened market. Absent where there is nothing to go back from. */
  back?: () => void;
}

const query = (selector: string) => document.querySelector<HTMLElement>(`[data-fusion-root] ${selector}`);

/** A row renders its Buy control once per layout, and only the current layout's one can take focus. */
const visibleBuy = (row: Element | null | undefined) =>
  [...(row?.querySelectorAll<HTMLButtonElement>("button[data-fusion-qb]") ?? [])].find((button) => button.offsetParent);

const marketRows = () => [...document.querySelectorAll<HTMLElement>("[data-fusion-root] #markets li[data-row-key]")];

const ARROWS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]);
const MARKET_SEARCH = "#markets input[data-fusion-search]";

/** The first market below the bar that floats over the list. */
function firstInView(rows: HTMLElement[]): HTMLElement | undefined {
  const top = query("[data-fusion-marketbar]")?.getBoundingClientRect().bottom ?? 0;
  return rows.find((row) => row.getBoundingClientRect().top >= top - 1);
}

/** How many cards share a line. The list has one market per line. */
function columns(rows: HTMLElement[]): number {
  const wrapped = rows.findIndex((row) => row.offsetTop !== rows[0]?.offsetTop);
  return wrapped < 0 ? Math.max(rows.length, 1) : wrapped;
}

/** Arrow keys walk the markets, starting with the first one in view. Up from the top returns to the search field.
 * Focus is the only cursor, so Enter and screen readers work unchanged. Returns whether focus moved: otherwise the key
 * scrolls the page or moves the text cursor as usual. */
function moveFocus(target: Element | null, key: string): boolean {
  const rows = marketRows(),
    line = columns(rows);
  const at = rows.findIndex((row) => row.contains(target));
  const sideways = key === "ArrowLeft" || key === "ArrowRight";
  if (sideways && (at < 0 || line === 1)) return false;
  const step = (sideways ? 1 : line) * (key === "ArrowDown" || key === "ArrowRight" ? 1 : -1);
  if (at < 0) {
    if (step < 0) return false;
    return focusRow(firstInView(rows));
  }
  if (step < 0 && !sideways && at < line) {
    query(MARKET_SEARCH)?.focus();
    return true;
  }
  return focusRow(rows[at + step]);
}

function focusRow(row: HTMLElement | undefined): boolean {
  if (!row) return false;
  row.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
  return true;
}

/** Focuses a field that the next page is about to render. Gives up after about a second. */
function focusWhenReady(selector: string, frames = 60): void {
  const field = query(selector);
  if (field) field.focus({ preventScroll: true });
  else if (frames > 0) requestAnimationFrame(() => focusWhenReady(selector, frames - 1));
}

const LETTER_CODE = /^Key([A-Z])$/;
/** The key as printed on a Latin keyboard, so the letters also work with a Hebrew or Cyrillic layout active. */
function latinKey(event: KeyboardEvent): string {
  if (event.key.length !== 1) return event.key;
  const letter = event.key.charCodeAt(0) > 127 ? LETTER_CODE.exec(event.code)?.[1] : undefined;
  return (letter ?? event.key).toLowerCase();
}

/** The keys worth learning: / token search, arrows, M markets, B buy, F favorites, H holdings, L launch, Esc back, ? help. None of
 * them signs or submits: B only selects Buy or moves focus to it, and Enter is still needed. Keys are ignored while typing, with a modifier held, or
 * while a dialog is open. Visitors can switch them off. */
export function useShortcuts(actions: ShortcutActions) {
  const [enabled, setEnabledState] = useState(true);
  const [helpOpen, setHelpOpen] = useState(false);
  const latest = useRef(actions);
  // Before paint, so a key pressed right after a page change already uses that page.
  useLayoutEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    const saved = readSaved(ENABLED_KEY);
    if (saved.kind === "some" && saved.value === "off") setEnabledState(false);
  }, []);
  const setEnabled = (next: boolean) => {
    setEnabledState(next);
    saveText(ENABLED_KEY, next ? "on" : "off");
  };
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const typing = !!target?.closest(FIELD);
      if (typing && event.key === "Escape" && target instanceof HTMLElement) {
        target.blur();
        return;
      }
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // A native dialog stays in the page for a moment after it closes.
      if (query('[role="dialog"]:not(dialog)') || query("dialog[open]")) return;
      if (ARROWS.has(event.key)) {
        const vertical = event.key === "ArrowDown" || event.key === "ArrowUp";
        if (typing && !(vertical && target?.matches(MARKET_SEARCH))) return;
        if (!event.shiftKey && moveFocus(target, event.key)) event.preventDefault();
        return;
      }
      if (typing) return;
      const run = (action?: () => void) => {
        if (!action) return;
        event.preventDefault();
        action();
      };
      switch (latinKey(event)) {
        case "?":
          return run(() => setHelpOpen(true));
        case "/":
          return run(() => {
            // While a basket is being built its own asset search is on screen. Everywhere else the search is at home.
            const picker = query("#launch-assets input[data-fusion-search]");
            if (picker) return picker.focus();
            latest.current.showScope("all");
            focusWhenReady(MARKET_SEARCH);
          });
        case "m":
          return run(latest.current.markets);
        case "f":
          return run(() => latest.current.showScope("favorites"));
        case "h":
          return run(() => latest.current.showScope("holdings"));
        case "l":
          return run(latest.current.launch);
        case "b": {
          const tab = query('[data-fusion-trade="buy"]');
          if (tab) {
            return run(() => {
              tab.click();
              query("input[data-fusion-amount]")?.focus();
            });
          }
          const rows = marketRows();
          const row = rows.find((item) => item.contains(document.activeElement)) ?? firstInView(rows);
          return run(() => visibleBuy(row)?.focus());
        }
        case "Escape":
          return run(latest.current.back);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
  return { enabled, setEnabled, helpOpen, setHelpOpen };
}
