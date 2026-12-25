"use client";
import { useEffect } from "react";
import { TRANSACTION_RECOVERY_POLL_MS } from "../../config/constants";
import type { Address, Backend } from "../core";

/** The connected wallet owns receipt checks independently of the catalog and snapshot reads. */
export function useTransactionRecovery(backend: Backend, account: Address | undefined) {
  useEffect(() => {
    if (!account || !backend.resumeTransactions) return;
    let active = true;
    let queued = false;
    const resume = () => {
      if (queued) return;
      queued = true;
      // Coalesce wake events and let cleanup retire a superseded mount before starting any RPC.
      queueMicrotask(() => {
        queued = false;
        if (active && document.visibilityState !== "hidden" && navigator.onLine !== false) {
          backend.resumeTransactions?.(account);
        }
      });
    };
    resume();
    const timer = setInterval(resume, TRANSACTION_RECOVERY_POLL_MS);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [backend, account]);
}
