"use client";
import { useEffect, useState } from "react";
import { Contract } from "ethers";
import type { LiveBackend } from "./backend";
import type { Address, BlockRef } from "./types";
import { EXECUTOR_ABI } from "./abi";
import { encodeExecutionRoute } from "./executionRoutes";
import { discoverV3BasketRoutes } from "./basketRoutes";
import { assessConstituent } from "./venues/constituent";
import { ConstituentAvailabilityError, isRetryableConstituentError } from "./constituentAvailability";
import { errorMessage } from "./units";

export type BasketEligibility =
  | { status: "checking" }
  | { status: "available"; description: string }
  | { status: "unavailable"; reason: string }
  | { status: "error"; reason: string };
type Result = Exclude<BasketEligibility, { status: "checking" }>;
type Queue = { active: number; waiting: Array<() => void>; entries: Map<string, Promise<Result>> };
const queues = new WeakMap<LiveBackend, Queue>();

/** Metadata only proves discovery. Check the deployed executor separately, without salt mining or a launch quote. */
export function checkBasketEligibility(
  backend: LiveBackend,
  block: BlockRef,
  token: Address,
  refresh = false,
): Promise<Result> {
  let queue = queues.get(backend);
  if (!queue) {
    queue = { active: 0, waiting: [], entries: new Map() };
    queues.set(backend, queue);
  }
  const state = queue;
  const key = `${block.number}:${block.hash}:${token.toLowerCase()}`;
  if (refresh) state.entries.delete(key);
  const cached = state.entries.get(key);
  if (cached) return cached;
  const result = (async (): Promise<Result> => {
    if (state.active >= 2) await new Promise<void>((resolve) => state.waiting.push(resolve));
    else state.active++;
    try {
      const { provider, manifest } = backend;
      const assessment = await assessConstituent(provider, manifest, token, block, undefined, backend.deployments);
      if (assessment.route?.length)
        return {
          status: "available",
          description: `USDC · ${assessment.route.length} swap${assessment.route.length === 1 ? "" : "s"} · V4`,
        };
      if (manifest.executionVersion !== 2)
        return {
          status: "unavailable",
          reason: "This deployment requires a supported V4 USDC route. V3 routing requires the upgraded executor.",
        };
      const discovery = await discoverV3BasketRoutes(provider, token, block);
      const executor = new Contract(manifest.contracts.executor, EXECUTOR_ABI, provider);
      let readFailed = discovery.issues?.some((issue) => issue.code === "READ_FAILED");
      for (const candidate of discovery.candidates) {
        try {
          await executor.validateTypedRoute(encodeExecutionRoute(candidate.route), manifest.settlementToken, token, {
            blockTag: block.number,
          });
          if ((await provider.getBlock(block.number))?.hash !== block.hash)
            throw new ConstituentAvailabilityError("SNAPSHOT", "Route snapshot changed; refresh and retry.");
          return {
            status: "available",
            description: candidate.route.fees.length === 1 ? "USDC → asset · V3" : "USDC → WETH → asset · V3",
          };
        } catch (error) {
          if (isRetryableConstituentError(error)) readFailed = true;
        }
      }
      if (readFailed)
        return {
          status: "error",
          reason: "Could not verify the funding route from RPC. Retry when connectivity returns.",
        };
      return {
        status: "unavailable",
        reason:
          "No supported liquid USDC route found (direct or through WETH). Remove this asset or retry after liquidity changes.",
      };
    } catch (error) {
      return { status: isRetryableConstituentError(error) ? "error" : "unavailable", reason: errorMessage(error) };
    } finally {
      const next = state.waiting.shift();
      if (next) next();
      else state.active--;
    }
  })();
  state.entries.set(key, result);
  void result.then((value) => {
    if (value.status === "error" && state.entries.get(key) === result) state.entries.delete(key);
  });
  // Keep only a bounded history; backend identity and block hash isolate fork resets.
  while (state.entries.size > 128) state.entries.delete(state.entries.keys().next().value!);
  return result;
}

export function useBasketEligibility(
  backend: LiveBackend | undefined,
  block: BlockRef | undefined,
  tokens: readonly Address[],
  refresh = 0,
) {
  const selection = tokens.map((token) => token.toLowerCase()).join(",");
  const scope = block ? `${block.number}:${block.hash}:${selection}:${refresh}` : selection;
  const [state, setState] = useState<{
    backend?: LiveBackend;
    scope: string;
    results: Record<string, BasketEligibility>;
  }>({ scope: "", results: {} });
  useEffect(() => {
    let cancelled = false;
    const results: Record<string, BasketEligibility> = {};
    setState({ backend, scope, results });
    if (backend && block)
      for (const token of tokens) {
        void checkBasketEligibility(backend, block, token, refresh > 0).then((result) => {
          if (cancelled) return;
          results[token.toLowerCase()] = result;
          setState({ backend, scope, results: { ...results } });
        });
      }
    return () => {
      cancelled = true;
    };
  }, [backend, scope]); // tokens and block are represented by scope.
  return Object.fromEntries(
    tokens.map((token) => [
      token.toLowerCase(),
      state.backend === backend && state.scope === scope
        ? (state.results[token.toLowerCase()] ?? { status: "checking" })
        : { status: "checking" },
    ]),
  ) as Record<string, BasketEligibility>;
}
