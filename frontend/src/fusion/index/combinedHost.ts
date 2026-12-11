import { err } from "@fusion/catalog-contracts";
import type { Backend } from "../core";
import type { IndexHost } from "./originalHost";
import { errorMessage } from "../live/units";

/** Both models are read at the same verified block; legacy operations remain available. */
export function combinedIndexHost(legacy: Backend, index: IndexHost): Backend {
  return { ...legacy,
    resumeTransactions(account) { legacy.resumeTransactions?.(account); index.resumeTransactions?.(account); },
    async loadShell(account, signal) {
      if (!index.loadShell) return err({ code: "UNSUPPORTED", message: "Shell reads are unavailable." });
      return index.loadShell(account, signal);
    },
    async loadTokenSnapshot(identity, account, signal) {
      if (!index.loadTokenSnapshot || !legacy.loadTokenSnapshot) return err({ code: "UNSUPPORTED", message: "Detail reads are unavailable." });
      const deposit = await index.loadTokenSnapshot(identity, account, signal);
      if (deposit.kind === "ok" || deposit.error.code !== "NOT_FOUND") return deposit;
      return legacy.loadTokenSnapshot(identity, account, signal);
    },
    async load(account, signal) {
    const native = await legacy.load(account, signal);
    if (!native.live) throw new Error("Legacy portfolio snapshot is unavailable.");
    try {
      const deposits = await index.load(account, signal, native.live.block);
      if (!deposits.live || native.live.chainId !== deposits.live.chainId
        || native.live.quote.address.toLowerCase() !== deposits.live.quote.address.toLowerCase()
        || native.live.block.hash !== deposits.live.block.hash) throw new Error("Portfolio deployment identity mismatch.");
      return { ...native, live: { ...native.live,
        activityKeys: [...(native.live.activityKeys ?? []), ...(deposits.live.activityKeys ?? [])],
        markets: [...native.live.markets, ...deposits.live.markets],
        warnings: [...native.live.warnings, ...deposits.live.warnings] } };
    } catch (error) {
      signal?.throwIfAborted();
      return { ...native, live: { ...native.live, warnings: [...native.live.warnings,
        { code: "DEPLOYMENT_READ_FAILED", message: `Deposit portfolios: ${errorMessage(error)}` }] } };
    }
  } };
}
