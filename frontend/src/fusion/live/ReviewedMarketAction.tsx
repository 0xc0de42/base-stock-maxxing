"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button } from "@/src/ui";
import { executionEnabled } from "./deployment";
import type { LiveBackend } from "./backend";
import { PlanReview, ProgressNotice } from "./components";
import type { Address, ExecutionResult, LiveSnapshot, PreparedAction, Progress } from "./types";
import { errorMessage, sameAddress } from "./units";

export interface MarketActionHost {
  backend: LiveBackend;
  snapshot: LiveSnapshot;
  account?: Address;
  wrongNetwork: boolean;
  onConfirmed(): Promise<void>;
}

// Mount inside the wallet/deployment/vault-keyed detail. Fields belong inside
// this control so edits discard reviews and wallet operations lock their inputs.
export function ReviewedMarketAction({
  backend,
  snapshot,
  account,
  wrongNetwork,
  onConfirmed,
  prepare,
  vault,
  children,
}: MarketActionHost & {
  prepare(account: Address): Promise<PreparedAction>;
  vault: Address;
  children: ReactNode;
}) {
  const [plan, setPlan] = useState<PreparedAction>();
  const [progress, setProgress] = useState<Progress>();
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<ExecutionResult>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const active = useRef(false);
  const owner = useRef<LiveBackend>(undefined);
  const currentBackend = useRef(backend);
  currentBackend.current = backend;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const scoped =
    account &&
    snapshot.account &&
    sameAddress(account, snapshot.account) &&
    !wrongNetwork &&
    executionEnabled(backend.manifest) &&
    backend.manifest.chainId === snapshot.chainId &&
    sameAddress(snapshot.factory, backend.manifest.contracts.factory);
  const visible = scoped && owner.current === backend ? plan : undefined;
  const clear = () => {
    setPlan(undefined);
    setReceipt(undefined);
    setError("");
  };
  const run = async (action: "prepare" | "approve" | "execute") => {
    if (!scoped || !account || locked.current || (action !== "prepare" && !visible)) return;
    locked.current = true;
    setBusy(true);
    clear();
    const current = () => active.current && currentBackend.current === backend;
    const report = (event: Progress) => {
      if (current()) setProgress(event);
    };
    try {
      if (action === "execute" && visible) {
        const result = await backend.execute(visible, report);
        if (current()) {
          setReceipt(result);
          await onConfirmed();
        }
        return;
      }
      if (action === "approve" && visible) await backend.approve(visible, report);
      if (!current()) return;
      setProgress({ stage: "validating", message: "Preparing transaction review…" });
      const next = await prepare(account);
      if (
        !next.request ||
        !sameAddress(next.request.vault, vault) ||
        !sameAddress(next.binding.account, account) ||
        next.binding.chainId !== snapshot.chainId ||
        !sameAddress(next.binding.factory, snapshot.factory)
      )
        throw new Error("The prepared transaction belongs to a different wallet, market or deployment.");
      if (current()) {
        owner.current = backend;
        setPlan(next);
      }
    } catch (cause) {
      if (current()) setError(errorMessage(cause));
    } finally {
      locked.current = false;
      if (current()) {
        setBusy(false);
        setProgress(undefined);
      }
    }
  };
  return (
    <div className="space-y-3">
      <fieldset disabled={busy || !scoped} onChange={clear} className="min-w-0 space-y-3">
        {children}
        <Button onClick={() => void run("prepare")}>Prepare review</Button>
      </fieldset>
      {!scoped && (
        <Alert tone="warning">
          Connect the matching wallet and network. Transaction preparation requires execution to be enabled for this
          deployment.
        </Alert>
      )}
      <ProgressNotice progress={progress} />
      {error && <Alert tone="danger">{error}</Alert>}
      {visible && (
        <PlanReview
          plan={visible}
          snapshot={snapshot}
          busy={busy}
          onRefresh={() => void run("prepare")}
          onApprove={() => void run("approve")}
          onExecute={() => void run("execute")}
        />
      )}
      {receipt && (
        <p role="status" className="break-all text-sm">
          Transaction confirmed in block {receipt.blockNumber} · {receipt.hash}
        </p>
      )}
    </div>
  );
}
