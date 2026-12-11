"use client";
import { useEffect, useState } from "react";

/** The value after it has been unchanged for `delayMs`; a zero delay applies immediately. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) {
      setSettled(value);
      return;
    }
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/** Search typing pause before a server query is issued. */
export const SEARCH_DELAY_MS = 250;
