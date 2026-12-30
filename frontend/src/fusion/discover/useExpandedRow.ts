"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** How long the pointer rests on a row before it opens, so moving across the list opens nothing. */
const INTENT_MS = 140;
/** Just longer than the reveal in ui/baseCss.ts. The render that follows measures the rows at their final height. */
const SETTLED_MS = 220;

type Timer = ReturnType<typeof setTimeout>;

/** Which row of a list shows its details. One row closes while the next one opens, so the rows below both stay where
 * they are and the pointer keeps its place. Only a moving mouse or keyboard focus opens a row: scrolling under a
 * resting pointer does not, and touch has no hover. */
export function useExpandedRow(enabled: boolean) {
  const [state, setState] = useState<{ open?: string; closing?: string }>({});
  const intent = useRef<Timer>(undefined);
  const settled = useRef<Timer>(undefined);
  const wanted = useRef<string>(undefined);
  const at = useRef({ x: NaN, y: NaN });

  const show = useCallback((key: string | undefined) => {
    wanted.current = key;
    clearTimeout(intent.current);
    setState((current) => (current.open === key ? current : { open: key, closing: current.open }));
    clearTimeout(settled.current);
    settled.current = setTimeout(() => setState((current) => ({ open: current.open })), SETTLED_MS);
  }, []);
  const plan = useCallback(
    (key: string | undefined) => {
      if (wanted.current === key) return;
      wanted.current = key;
      clearTimeout(intent.current);
      intent.current = setTimeout(() => show(key), INTENT_MS);
    },
    [show],
  );
  useEffect(() => {
    if (!enabled) {
      wanted.current = undefined;
      clearTimeout(intent.current);
      setState({});
    }
  }, [enabled]);
  useEffect(
    () => () => {
      clearTimeout(intent.current);
      clearTimeout(settled.current);
    },
    [],
  );

  /** For the list element; rows are found by their `data-row-key`. */
  const listeners = useMemo(() => {
    const rowOf = (target: EventTarget) =>
      target instanceof Element ? target.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey : undefined;
    return {
      onPointerMove(event: React.PointerEvent) {
        if (event.pointerType !== "mouse") return;
        if (event.clientX === at.current.x && event.clientY === at.current.y) return;
        at.current = { x: event.clientX, y: event.clientY };
        plan(rowOf(event.target));
      },
      onPointerLeave: () => plan(undefined),
      onFocus(event: React.FocusEvent) {
        if (event.target.matches(":focus-visible")) show(rowOf(event.target));
      },
      onBlur(event: React.FocusEvent) {
        if (!event.currentTarget.contains(event.relatedTarget)) plan(undefined);
      },
    };
  }, [plan, show]);
  return { open: state.open, closing: state.closing, listeners: enabled ? listeners : undefined };
}
