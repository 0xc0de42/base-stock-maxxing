"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { MARKET_STATS_POLL_MS } from "../../config/constants";
import type { LiveBackend } from "./backend";
import type { Address, LiveSnapshot } from "./types";
import { errorMessage } from "./units";
import { readMarketStats, type MarketStats } from "./marketStats";

const shared = new WeakMap<LiveBackend, Map<string, Promise<MarketStats>>>();
const missingVolume = (stats: MarketStats) => stats.price !== undefined && stats.volume === undefined;

function cachedRead(backend: LiveBackend, snapshot: LiveSnapshot, token: Address) {
  let cache = shared.get(backend);
  if (!cache) {
    cache = new Map();
    shared.set(backend, cache);
  }
  const key = snapshot.block.hash + ":" + token;
  let result = cache.get(key);
  if (!result) {
    result = readMarketStats(backend, snapshot, token);
    cache.set(key, result);
    const discard = () => {
      if (cache.get(key) === result) cache.delete(key);
    };
    result.then((stats) => {
      if (missingVolume(stats)) discard();
    }, discard);
    if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  }
  return result;
}

export function useMarketStats(
  backend: LiveBackend | undefined,
  snapshot: LiveSnapshot | undefined,
  tokens: string[],
  limit: number,
  confirmedBlock?: number,
) {
  const keys = [...new Set(tokens.map((t) => t.toLowerCase()))].join(",");
  const head = snapshot?.block.hash;
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const scope = useMemo(
    () => ({ running: false, active: true, missingHistory: new Set<Address>() }),
    [backend, keys, limit, confirmedBlock],
  );
  const [state, setState] = useState<{ backend?: LiveBackend; rows: Record<string, MarketStats> }>({ rows: {} });
  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
    };
  }, [scope]);
  useEffect(() => {
    if (!backend || !head || !keys) return;
    const source = backend;
    // Finish each bounded pass even when Base advances while it is running.
    // Resetting at each poll would permanently starve slower markets.
    const run = async (retryHistory = false) => {
      if (scope.running || (retryHistory && !scope.missingHistory.size)) return;
      scope.running = true;
      try {
        while (scope.active && latest.current) {
          const at = latest.current;
          const queue = retryHistory ? [...scope.missingHistory] : (keys.split(",").slice(0, limit) as Address[]);
          scope.missingHistory.clear();
          retryHistory = false;
          async function worker() {
            while (scope.active) {
              const token = queue.shift();
              if (!token) return;
              const stats: MarketStats = await cachedRead(source, at, token).catch((error) => ({
                error: errorMessage(error),
              }));
              if (missingVolume(stats)) scope.missingHistory.add(token);
              if (scope.active)
                setState((previous) => ({
                  backend: source,
                  rows: {
                    ...(previous.backend === source ? previous.rows : {}),
                    [token]: { ...stats, blockNumber: at.block.number, blockHash: at.block.hash },
                  },
                }));
            }
          }
          await Promise.all([worker(), worker()]);
          if (latest.current?.block.hash === at.block.hash) break;
        }
      } finally {
        scope.running = false;
      }
    };
    void run();
    // A fork or quiet chain can stay at the same head throughout an RPC outage.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void run(true);
    }, MARKET_STATS_POLL_MS);
    return () => clearInterval(timer);
  }, [backend, head, keys, limit, scope]);
  return useMemo(() => {
    if (state.backend !== backend || !snapshot) return {};
    return Object.fromEntries(
      Object.entries(state.rows).filter(
        ([, row]) => row.blockNumber! < snapshot.block.number || row.blockHash === snapshot.block.hash,
      ),
    );
  }, [state, backend, snapshot?.block.hash, snapshot?.block.number]);
}
