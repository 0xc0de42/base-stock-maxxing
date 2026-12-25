"use client";
import { useEffect, useState } from "react";
import type { DiscoverTotals, Option } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import { assetSession } from "./useAssetData";
import type { AssetViewQuery } from "./views";

export type DiscoverTotalsRead =
  { status: "loading" } | { status: "failed" } | { status: "ready"; totals: DiscoverTotals };
const REFRESH_MS = 60_000;

/** Totals over every market. `revision` is the listed snapshot, so an accepted refresh or launch updates both.
 * A failed refresh keeps the last totals; a failed first read is retried on the same interval. */
export function useDiscoverTotals(query: Option<AssetViewQuery>, revision: string | undefined): DiscoverTotalsRead {
  const scope = query.kind === "some" ? query.value.scope : undefined;
  const chainId = query.kind === "some" ? (query.value.executionChainId ?? query.value.scope.chainId) : 0;
  const key = JSON.stringify([scope?.chainId, scope?.deploymentId, chainId]);
  const [state, setState] = useState<{ key: string; read: DiscoverTotalsRead }>();
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    let reading = false;
    const fail = () =>
      setState((previous) =>
        previous?.key === key && previous.read.status === "ready" ? previous : { key, read: { status: "failed" } },
      );
    const load = async () => {
      const result = await assetSession(scope, chainId).client.read(
        { version: 2, kind: "totals", scope },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.kind === "ok" && result.value.kind === "totals")
        setState({ key, read: { status: "ready", totals: result.value.totals } });
      else fail();
    };
    const refresh = () => {
      if (reading || document.hidden) return;
      reading = true;
      load()
        .catch((error: unknown) => {
          // The client answers an expected failure with a result; a throw here is a defect. Surface it, don't hang.
          logger.error("assets.totals.defect", { error });
          if (!controller.signal.aborted) fail();
        })
        .finally(() => {
          reading = false;
        });
    };
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key, revision]);
  return state?.key === key ? state.read : { status: "loading" };
}
