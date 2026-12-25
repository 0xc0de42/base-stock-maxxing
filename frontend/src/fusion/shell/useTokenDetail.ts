"use client";
import { assertNever, err, none, some, type Option } from "@fusion/catalog-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BASE_CHAIN_ID } from "../../config/constants";
import { logger } from "../../config/logger";
import { type Address, type Backend, same, type Snapshot } from "../core";
import type { HostReadError, HostReadResult, TokenSnapshotIdentity } from "../live/hostReads";
import type { LiveMarket, LiveSnapshot } from "../live/types";
import { subscribeLaunchEvidence } from "../live/launchReceipt";

const DETAIL_POLL_MS = 15_000;

/** A detail read failure shown to the user; cancellation is never shown. */
export interface DetailError {
  code: Exclude<HostReadError["code"], "CANCELLED">;
  message: string;
}

/** One selected market, read on demand. Never derived from table rows. */
export type TokenDetail =
  | { status: "closed" }
  | { status: "loading" }
  | { status: "ready"; live: LiveSnapshot; market: LiveMarket; refreshError: Option<DetailError> }
  | { status: "failed"; error: DetailError };

/** Reads `Backend.loadTokenSnapshot` for the opened market only. Selecting another market, closing the
 * detail, or changing account/backend aborts the prior read, and its late result is ignored, so a detail
 * never shows another account's read. A failed refresh keeps the last verified read with a visible error. */
export function useTokenDetail(
  backend: Backend,
  identity: Option<TokenSnapshotIdentity>,
  account: Address | undefined,
) {
  const key = identity.kind === "some" ? `${identity.value.chainId}:${identity.value.address.toLowerCase()}` : "";
  // The scope captures the identity it was created for; a new object with the same key reuses it.
  const scope = useMemo(
    () => ({
      identity: identity.kind === "some" ? identity.value : undefined,
      active: true,
      controller: undefined as AbortController | undefined,
    }),
    [backend, account, key], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [state, setState] = useState<{ scope: typeof scope; value: TokenDetail } | null>(null);
  const refresh = useCallback(async () => {
    const target = scope.identity;
    if (!target || !scope.active || scopeRef.current !== scope) return;
    scope.controller?.abort();
    const controller = new AbortController();
    scope.controller = controller;
    const isCurrent = () => !controller.signal.aborted && scopeRef.current === scope;
    const fail = (error: DetailError) =>
      setState((prev) =>
        prev?.scope === scope && prev.value.status === "ready"
          ? { scope, value: { ...prev.value, refreshError: some(error) } }
          : { scope, value: { status: "failed", error } },
      );
    // A retry after failure shows loading again; a refresh of a ready detail keeps it visible.
    setState((prev) =>
      prev?.scope === scope && prev.value.status === "failed" ? { scope, value: { status: "loading" } } : prev,
    );
    try {
      const result: HostReadResult<Snapshot> = backend.loadTokenSnapshot
        ? await backend.loadTokenSnapshot(target, account, controller.signal)
        : err({ code: "UNSUPPORTED", message: "Market details are unavailable for this deployment." });
      if (!isCurrent()) return;
      if (result.kind === "error") {
        const { code, message } = result.error;
        if (code !== "CANCELLED") fail({ code, message });
        return;
      }
      const live = result.value.live;
      const market = live?.markets.length === 1 ? live.markets[0] : undefined;
      if (!live || !market || !same(market.token.address, target.address)) {
        logger.error("detail.read.failed", { code: "DIFFERENT_MARKET" });
        fail({ code: "READ_FAILED", message: "The market could not be verified." });
        return;
      }
      setState({ scope, value: { status: "ready", live, market, refreshError: none() } });
    } catch (defect) {
      // Adapters translate expected failures into results; a throw here is a defect. Surface it, don't hang.
      if (!isCurrent()) return;
      logger.error("detail.read.defect", { error: defect });
      fail({ code: "READ_FAILED", message: "The market could not be verified." });
    } finally {
      if (scope.controller === controller) scope.controller = undefined;
    }
  }, [backend, account, scope]);
  useEffect(() => {
    if (!scope.identity) return;
    scope.active = true;
    /** Nobody waits for these reads. `refresh` shows a failed read itself, so only a defect in `refresh` arrives here. */
    const startRefresh = () => {
      refresh().catch((error: unknown) => logger.error("detail.refresh.defect", { error }));
    };
    startRefresh();
    const poll = () => {
      if (!scope.controller && document.visibilityState !== "hidden" && navigator.onLine !== false) startRefresh();
    };
    const timer = setInterval(poll, DETAIL_POLL_MS);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("online", poll);
    const unsubscribe = subscribeLaunchEvidence(({ state, evidence }) => {
      const target = scope.identity;
      if (
        !target ||
        scopeRef.current !== scope ||
        target.address.toLowerCase() !== evidence.share.toLowerCase() ||
        !account ||
        !same(account, evidence.account) ||
        (target.chainId !== BASE_CHAIN_ID && target.chainId !== evidence.chainId)
      )
        return;
      if (state === "reorged") {
        scope.controller?.abort();
        setState({ scope, value: { status: "loading" } });
      }
      startRefresh();
    });
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("online", poll);
      scope.active = false;
      scope.controller?.abort();
      clearInterval(timer);
    };
  }, [refresh, scope]);
  const detail: TokenDetail = !scope.identity
    ? { status: "closed" }
    : state?.scope === scope
      ? state.value
      : { status: "loading" };
  return { detail, refresh };
}

/** Message key for a detail failure shown to the user. */
export function detailErrorKey(code: DetailError["code"]): string {
  switch (code) {
    case "INVALID_IDENTITY":
      return "detail.error.invalidIdentity";
    case "NOT_FOUND":
      return "detail.error.notFound";
    case "UNSUPPORTED":
      return "detail.error.unsupported";
    case "READ_FAILED":
      return "detail.error.readFailed";
    default:
      return assertNever(code);
  }
}
