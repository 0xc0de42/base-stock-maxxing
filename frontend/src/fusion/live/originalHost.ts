import { err } from "@fusion/catalog-contracts";
import { projectHostSnapshot } from "./hostReads";
import { loadActivityKeys } from "./activity";
import { resumeTransactions } from "./recovery";
import type { Backend } from "../core";
import type { LiveBackend } from "./backend";
import { resolveRegisteredBacking } from "./registeredBacking";
import { errorMessage } from "./units";
import type { Address, LiveSnapshot, Venue } from "./types";

/** Discovery is aggregated; each market retains its owning factory's snapshot. */
export function originalHost(backend: LiveBackend, scope: string, backends: LiveBackend[] = [backend]): Backend {
  const unavailable = (): never => {
    throw new Error("Live transaction preparation is unavailable for this control.");
  };
  return {
    mode: "live",
    resumeTransactions(account) {
      for (const owner of backends) resumeTransactions(owner, account);
    },
    async loadShell(account, signal) {
      const [shell, activityKeys] = await Promise.all([
        backend.loadShell(account, signal),
        signal?.aborted ? [] : loadActivityKeys(backends, account),
      ]);
      if (shell.kind === "ok") shell.value.activityKeys = activityKeys;
      return projectHostSnapshot(shell, scope, BigInt(backend.manifest.maxSupply));
    },
    async loadTokenSnapshot(identity, account, signal) {
      for (const owner of backends) {
        const result = await owner.loadTokenSnapshot(identity, account, signal);
        if (result.kind === "ok") return projectHostSnapshot(result, scope, BigInt(owner.manifest.maxSupply));
        if (result.error.code !== "NOT_FOUND") return result;
      }
      return err({ code: "NOT_FOUND", message: "Token is not registered with the configured factories." });
    },
    async load(account, signal) {
      signal?.throwIfAborted();
      const live = await loadMarkets(backend, backends, account, signal);
      return {
        mode: "live",
        live,
        scope,
        now: live.block.timestamp,
        factory: {
          address: live.factory,
          usd: live.quote.address,
          maxSupply: BigInt(backend.manifest.maxSupply),
          minimumLiquidity: 0n,
          identityReady: false,
          candidates: [],
        },
        assets: {},
        indexes: [],
        user: null,
        dividendsLive: false,
        routerReady: false,
      };
    },
    mineSalt: unavailable,
    predictToken: unavailable,
    mint: unavailable,
    redeem: unavailable,
    poolTrade: unavailable,
    claim: unavailable,
    observe: unavailable,
    accumulate: unavailable,
    retire: unavailable,
    forward: unavailable,
    dispatch: unavailable,
    create: unavailable,
  };
}

async function loadMarkets(
  backend: LiveBackend,
  backends: LiveBackend[],
  account?: Address,
  signal?: AbortSignal,
): Promise<LiveSnapshot> {
  if (backends.length === 1) {
    const snapshot = await backend.load(account, signal);
    signal?.throwIfAborted();
    snapshot.activityKeys = await loadActivityKeys([backend], snapshot.account);
    return snapshot;
  }
  const head = await backend.provider.getBlock("latest");
  if (!head?.hash) throw new Error("The latest confirmed block is unavailable.");
  const block = { number: head.number, hash: head.hash, timestamp: head.timestamp };
  const results = await Promise.allSettled(
    backends.map(async (b) => {
      const snapshot = await b.load(account, signal, block);
      signal?.throwIfAborted();
      snapshot.activityKeys = await loadActivityKeys([b], snapshot.account);
      return snapshot;
    }),
  );
  signal?.throwIfAborted();
  const deployments: Partial<Record<Venue, LiveSnapshot>> = {};
  const failures: LiveSnapshot["warnings"] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") deployments[backends[i].manifest.venue] = result.value;
    else
      failures.push({
        code: "DEPLOYMENT_READ_FAILED",
        message: `${backends[i].manifest.venue}: ${errorMessage(result.reason)}`,
      });
  });
  const primary = deployments[backend.manifest.venue] ?? Object.values(deployments)[0];
  if (!primary) throw new Error(failures.map((f) => f.message).join("; ") || "No Fusion deployment is available.");
  const unique = new Map(
    Object.values(deployments)
      .flatMap((s) => s.markets)
      .map((m) => [m.token.address.toLowerCase(), m]),
  );
  const markets = [...unique.values()];
  // Known configured factory tokens retain recursive backing semantics across venues.
  const registered = new Set(
    Object.values(deployments)
      .flatMap((s) => s.registeredTokens ?? s.markets.map((m) => m.token.address))
      .map((a) => a.toLowerCase()),
  );
  resolveRegisteredBacking(markets, block, primary.quote.address, registered);
  return {
    ...primary,
    markets,
    deployments,
    activityKeys: Object.values(deployments).flatMap((s) => s.activityKeys ?? []),
    warnings: [...Object.values(deployments).flatMap((s) => s.warnings), ...failures],
  };
}
