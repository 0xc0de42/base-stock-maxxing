import { err } from "@fusion/catalog-contracts";
import type { Backend } from "../core";
import type { IndexHost } from "./originalHost";
import { errorMessage } from "../live/units";

/** Both models are read at the same verified block; legacy operations remain available. */
export function combinedIndexHost(legacy: Backend, index: IndexHost): Backend {
  return {
    ...legacy,
    resumeTransactions(account) {
      legacy.resumeTransactions?.(account);
      index.resumeTransactions?.(account);
    },
    async loadShell(account, signal) {
      if (!index.loadShell) return err({ code: "UNSUPPORTED", message: "Shell reads are unavailable." });
      return index.loadShell(account, signal);
    },
    async loadTokenSnapshot(identity, account, signal) {
      if (!index.loadTokenSnapshot || !legacy.loadTokenSnapshot)
        return err({ code: "UNSUPPORTED", message: "Detail reads are unavailable." });
      const deposit = await index.loadTokenSnapshot(identity, account, signal);
      if (deposit.kind === "ok" || deposit.error.code !== "NOT_FOUND") return deposit;
      return legacy.loadTokenSnapshot(identity, account, signal);
    },
    load: combinedMarketLoad(legacy, index),
  };
}

/** The first host supplies the aggregate wallet context and pins the other registry to its block. */
export function combinedMarketLoad(primary: Backend, additional: IndexHost): Backend["load"] {
  return async (account, signal) => {
    const base = await primary.load(account, signal);
    if (!base.live) throw new Error("Primary portfolio snapshot is unavailable.");
    try {
      const deposits = await additional.load(account, signal, base.live.block);
      if (
        !deposits.live ||
        base.live.chainId !== deposits.live.chainId ||
        base.live.quote.address.toLowerCase() !== deposits.live.quote.address.toLowerCase() ||
        base.live.block.hash !== deposits.live.block.hash
      )
        throw new Error("Portfolio deployment identity mismatch.");
      return {
        ...base,
        live: {
          ...base.live,
          activityKeys: [...(base.live.activityKeys ?? []), ...(deposits.live.activityKeys ?? [])],
          markets: [...base.live.markets, ...deposits.live.markets],
          warnings: [...base.live.warnings, ...deposits.live.warnings],
        },
      };
    } catch (error) {
      signal?.throwIfAborted();
      return {
        ...base,
        live: {
          ...base.live,
          warnings: [
            ...base.live.warnings,
            { code: "DEPLOYMENT_READ_FAILED", message: `Deposit portfolios: ${errorMessage(error)}` },
          ],
        },
      };
    }
  };
}
