"use client";
import { useEffect, useMemo, useState } from "react";
import type { NestedCatalogResponse } from "@fusion/catalog-contracts";
import {
  adjacentPage,
  firstPage,
  requestCatalogPage,
  type BasketQuery,
  type CatalogFailure,
  type CatalogPage,
} from "./nestedCatalog";

export type BasketCatalogState =
  | { status: "inactive" | "checking" }
  | { status: "stale"; refresh(): void }
  | { status: "error"; error: CatalogFailure; refresh(): void }
  | {
      status: "ready";
      page: NestedCatalogResponse;
      refresh(): void;
      previous: ReturnType<typeof adjacentPage>;
      next: ReturnType<typeof adjacentPage>;
      navigate(direction: "previous" | "next"): void;
    };

type Load = { scope: ReturnType<typeof firstPage>; page: CatalogPage };

/** Each new scope invalidates visible data during render, before effect cleanup. */
export function useNestedCatalog(query: BasketQuery): BasketCatalogState {
  const first = firstPage(query);
  const scope = useMemo(() => first, [JSON.stringify(first)]);
  const [navigation, setNavigation] = useState<Load>();
  const load = useMemo(
    () => (navigation?.scope === scope ? navigation : scope.kind === "some" ? { scope, page: scope.value } : undefined),
    [scope, navigation],
  );
  const [completed, setCompleted] = useState<{ load: Load; result: Awaited<ReturnType<typeof requestCatalogPage>> }>();

  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const result = await requestCatalogPage(load.page, controller.signal);
      if (!controller.signal.aborted) setCompleted({ load, result });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  if (scope.kind === "none") return { status: "inactive" };
  if (!completed || completed.load !== load) return { status: "checking" };
  const refresh = () => setNavigation({ scope, page: scope.value });
  const { result } = completed;
  if (result.kind === "error")
    return result.error.code === "STALE_DRAFT"
      ? { status: "stale", refresh }
      : { status: "error", error: result.error, refresh };
  const page = result.value;
  return {
    status: "ready",
    page,
    refresh,
    previous: adjacentPage(page, "previous"),
    next: adjacentPage(page, "next"),
    navigate(direction) {
      const target = adjacentPage(page, direction);
      if (target.kind === "some") setNavigation({ scope, page: target.value });
    },
  };
}
