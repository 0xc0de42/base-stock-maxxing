"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Signer } from "ethers";
import { err, ok } from "@fusion/catalog-contracts";
import { Alert } from "@/src/ui";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";
import { assetSession } from "../assets/useAssetData";
import { readClankerPaths } from "./clankerPaths";
import { bpsText } from "../create/bps";
import { pctToBps, type CreateForm } from "../core";
import type { Address } from "../live/types";
import type { LaunchEvidence } from "../live/launchReceipt";
import { retryLaunch } from "../live/recovery";
import { PendingLaunch } from "../live/stepFailure";
import { startTransactionAction } from "../live/transactionAction";
import { errorMessage, hashValue, sameAddress } from "../live/units";
import type { WalletAnswer, WalletSession } from "../live/walletFailure";
import type { Ui } from "../shell/context";
import { startWalletAction } from "../shell/walletAction";
import { Amount } from "../ui/Amount";
import { indexedVault } from "../../../../packages/fusion-read/src/indexDeployment";
import { creationMatches, WalletForkError, type IndexClient } from "./client";
import type { IndexQuote } from "./types";
import { indexInputFromOriginalForm } from "./originalIndexLaunch";

import { resolveIndexIdentity } from "./identity";
import { LaunchReviewSummary } from "./LaunchReviewSummary";
import { NestedVaultFeeNote, VaultFeeBreakdown } from "./VaultFeeBreakdown";
import { isFeeVault, VAULT_FIRST_PURCHASE, vaultFeeInput } from "./vaultFees";

/** The step the wizard's last button runs. */
export interface LaunchAction {
  run(): void;
  disabled: boolean;
  busy: boolean;
  statusOnly: boolean;
}
interface Props {
  ui: Ui;
  onEditBasket(): void;
  client: IndexClient;
  clankerTokens: string[];
  form: CreateForm;
  total: string;
  account?: Address;
  wrongNetwork: boolean;
  localWalletRpc?: string;
  assetSymbols?: Record<string, string>;
  addLocalNetwork?(): Promise<void>;
  signer(): Promise<WalletAnswer<Signer>>;
  session(): Promise<WalletAnswer<WalletSession>>;
  onAction(action: LaunchAction | undefined): void;
  onConfirmed(evidence: LaunchEvidence): Promise<void> | void;
}
export function OriginalIndexLaunchReview(props: Props) {
  // The whole manifest is bound, so a new execution version, route policy or route configuration discards the review.
  const key = hashValue({
    form: props.form,
    total: props.total,
    account: props.account,
    manifest: props.client.manifest,
    wrongNetwork: props.wrongNetwork,
  });
  return <Review key={key} {...props} />;
}
function Review({
  ui,
  onEditBasket,
  client,
  clankerTokens,
  form,
  total,
  account,
  wrongNetwork,
  signer,
  session,
  onAction,
  onConfirmed,
  addLocalNetwork,
  localWalletRpc,
  assetSymbols,
}: Props) {
  const { t } = ui;
  const [quote, setQuote] = useState<IndexQuote>(),
    [error, setError] = useState("");
  const [forkError, setForkError] = useState<WalletForkError>();
  const [pending, setPending] = useState<PendingLaunch>();
  const [busy, setBusy] = useState(false),
    [progress, setProgress] = useState(""),
    [retry, setRetry] = useState(0);
  const alive = useRef(false),
    locked = useRef(false);
  // Freeze the selected identities for this draft, including across retries.
  // A catalog refresh cannot drop a required database path during review.
  const [tokens] = useState(clankerTokens);
  const currentClient = useRef(client);
  currentClient.current = client;
  const activeReview = () => alive.current && currentClient.current === client;
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const feeVault = isFeeVault(client);
  const { executionVersion } = client.manifest;
  const input = useMemo(
    () =>
      feeVault
        ? indexInputFromOriginalForm(
            { ...form, slippage: VAULT_FIRST_PURCHASE.slippagePercent },
            VAULT_FIRST_PURCHASE.budgetUsdc,
            executionVersion,
          )
        : indexInputFromOriginalForm(form, total),
    [feeVault, form, total, executionVersion],
  );
  const fees = useMemo(
    () => (feeVault ? vaultFeeInput(form, executionVersion) : undefined),
    [feeVault, form, executionVersion],
  );
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    // The review is keyed by account and network, so a wallet change remounts it with fresh state.
    if (!account || wrongNetwork) return;
    if (form.image && !/^(https:\/\/|ipfs:\/\/)/.test(form.image)) {
      setError("Use an HTTPS or IPFS image URL in Identity.");
      return;
    }
    if (fees?.kind === "error") {
      setError("Check the buy fee, sell fee and net fee mix in the Fee step.");
      return;
    }
    setBusy(true);
    setError("");
    setForkError(undefined);
    setQuote(undefined);
    setProgress("Quoting basket purchases…");
    const prepare = async () => {
      const resolved = await resolveIndexIdentity(input, client.manifest.chainId, controller.signal);
      if (resolved.kind === "error") return resolved;
      if (!active) return err({ code: "REVIEW_CHANGED", message: "Launch review changed." });
      const terms = fees ? { ...resolved.value, fees: fees.value } : resolved.value;
      if (!tokens.length) return ok(await client.prepareCreate(account, terms));
      const scope = { chainId: BASE_CHAIN_ID, deploymentId: client.manifest.contracts.factory.toLowerCase() };
      const catalog = assetSession(scope, client.manifest.chainId);
      const paths = await readClankerPaths(catalog.client, scope, tokens, controller.signal);
      if (paths.kind === "error") return paths;
      if (!active) return err({ code: "REVIEW_CHANGED", message: "Launch review changed." });
      return ok(await client.prepareCreate(account, terms, paths.value));
    };
    void prepare()
      .then((prepared) => {
        if (!active) return;
        if (prepared.kind === "error") setError(prepared.error.message);
        else setQuote(prepared.value);
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      })
      .finally(() => {
        if (active) {
          setBusy(false);
          setProgress("");
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [client, account, wrongNetwork, input, fees, retry, form.image, tokens]);
  // A fee vault launch is signed only after its actual fees have been shown. Under the indexed policy the launch is
  // simulated exactly, so its fees must also match the form.
  const feesMatch =
    !indexedVault(client.manifest) || (!!quote && fees?.kind === "ok" && creationMatches(quote, fees.value));
  const reviewedFees = feesMatch ? quote?.fees : undefined;
  const feesMissing = feeVault && !!quote && !reviewedFees;
  const run = async () => {
    if (locked.current || !account || wrongNetwork || !activeReview()) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setForkError(undefined);
    const stop = (message: string) => {
      if (!activeReview()) return;
      setError(message);
      setQuote(undefined);
    };
    try {
      if (pending) {
        const checked = await retryLaunch(client, account, pending);
        if (checked.kind === "error") return stop(checked.error.message);
        if (activeReview()) await onConfirmed(checked.value);
        return;
      }
      if (!quote || feesMissing) return;
      const current = await session();
      if (current.kind === "error") return stop(current.error.message);
      const isCurrent = () =>
        activeReview() && current.value.isCurrent() && sameAddress(current.value.account, account);
      if (!isCurrent()) return stop("Wallet changed. Refresh the launch quote.");
      const wallet = await signer();
      if (wallet.kind === "error") return stop(wallet.error.message);
      const evidence = await client.executeLaunch(
        quote,
        wallet.value,
        (message) => {
          if (isCurrent()) setProgress(message);
        },
        isCurrent,
      );
      if (isCurrent()) await onConfirmed(evidence);
    } catch (e) {
      if (activeReview()) {
        if (e instanceof PendingLaunch) setPending(e);
        setError(errorMessage(e));
        setForkError(e instanceof WalletForkError ? e : undefined);
        setQuote(undefined);
      }
    } finally {
      locked.current = false;
      if (activeReview()) {
        setBusy(false);
        setProgress("");
      }
    }
  };
  const setUpLocalNetwork = async (add: () => Promise<void>) => {
    setBusy(true);
    try {
      await add();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const runRef = useRef(run);
  runRef.current = run;
  const statusOnly = !!pending;
  const disabled = busy || ((!quote || feesMissing) && !statusOnly) || !account || wrongNetwork;
  useEffect(() => {
    const start = () => startTransactionAction("launch", () => runRef.current());
    onAction({ run: start, disabled, busy, statusOnly });
  }, [onAction, disabled, busy, statusOnly]);
  useEffect(() => () => onAction(undefined), [onAction]);
  const money = (v: bigint) => <Amount raw={v} token={{ symbol: "USDC", decimals: 6 }} />;
  const feeRows: Array<[string, string]> =
    fees?.kind !== "ok"
      ? []
      : [
          [t("fees.buyFee"), `${fees.value.depositPercent}%`],
          [t("fees.sellFee"), `${fees.value.withdrawalPercent}%`],
          [
            t("review.split"),
            t("review.splitValue", {
              acc: fees.value.accumulationPercent,
              creator: bpsText(10_000 - pctToBps(fees.value.accumulationPercent)),
            }),
          ],
        ];
  // The fee vault summary shows identity and spend beside the terms.
  const identityRows: Array<[string, string]> = feeVault
    ? []
    : [
        ["Name", form.name],
        ["Symbol", form.symbol.toUpperCase()],
        ["Maximum USDC spend", `${total} USDC`],
        ["Initial ownership", "100% to your wallet"],
      ];
  const rows: Array<[string, ReactNode]> = [...identityRows];
  if (quote && !feeVault) rows.push(["Estimated basket purchase", money(quote.estimatedUsdc)]);
  if (quote)
    rows.push([
      t("review.shares"),
      <Amount key="shares" raw={quote.shares} token={{ symbol: form.symbol.toUpperCase(), decimals: 18 }} />,
    ]);
  rows.push([t("review.slippage"), `${input.slippagePercent}%`], [t("review.gas"), t("review.gasNote")]);
  const detail = ([label, value]: [string, ReactNode]) => (
    <div key={label} className="flex justify-between gap-4 py-2">
      <dt className="text-muted">{label}</dt>
      <dd className="max-w-[65%] break-words text-right font-mono">{value}</dd>
    </div>
  );
  return (
    <div className="space-y-4">
      <div className={feeVault ? "grid items-start gap-x-10 gap-y-4 lg:grid-cols-2" : "space-y-3"}>
        {feeVault && (
          <LaunchReviewSummary
            ui={ui}
            onEditBasket={onEditBasket}
            name={form.name}
            symbol={form.symbol}
            image={form.imagePreview}
            total={input.budgetUsdc}
            picks={form.picks}
            symbols={assetSymbols}
            rows={quote?.rows ?? []}
          />
        )}
        <div className="min-w-0 space-y-3">
          <dl className="divide-y divide-white/[0.06] text-sm">{rows.map(detail)}</dl>
          {feeRows.length > 0 && (
            <dl
              aria-label={t("review.terms")}
              className="divide-y divide-white/[0.06] border border-white/15 px-3 py-1 text-sm"
            >
              {feeRows.map(detail)}
            </dl>
          )}
          {reviewedFees && <VaultFeeBreakdown t={t} kind="create" fees={reviewedFees} />}
          {quote && <NestedVaultFeeNote t={t} quote={quote} />}
          {feesMissing && <Alert tone="warning">{t("vaultFee.launchMismatch")}</Alert>}
        </div>
      </div>
      {quote && !feeVault && (
        <ul className="divide-y divide-white/[0.06] text-sm">
          {quote.rows.map((row) => (
            <li key={row.token.address} className="flex justify-between gap-3 py-2">
              <span>{row.token.symbol}</span>
              <span className="break-all text-right font-mono text-xs text-muted">
                <Amount raw={row.amount} token={row.token} />
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs leading-5 text-dim">
        {feeVault
          ? t("review.note")
          : "Your deposit buys the basket and mints your shares. Unspent USDC is returned. Gas is additional. Later deposits mint proportional shares; redemptions burn them."}
      </p>
      {progress && (
        <p role="status" className="break-all text-sm text-muted">
          {progress}
        </p>
      )}
      {(!account || wrongNetwork) && <Alert tone="info">Connect your wallet on Base to review this launch.</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
      {/* Chain internals help testers on a fork. On Base itself the message above is enough. */}
      {forkError && client.manifest.chainId !== BASE_CHAIN_ID && (
        <details className="break-all text-xs text-muted">
          <summary>Connection details</summary>
          <p>
            Chain {client.manifest.chainId}, block {forkError.blockNumber}
          </p>
          <p>App hash: {forkError.appHash}</p>
          <p>Wallet hash: {forkError.walletHash ?? "Unavailable"}</p>
        </details>
      )}
      {forkError && addLocalNetwork && !busy && (
        <button
          type="button"
          className="text-xs underline"
          onClick={() => startWalletAction("add-local-network", () => setUpLocalNetwork(addLocalNetwork))}
        >
          Set up app’s local network
        </button>
      )}
      {forkError && client.manifest.chainId === ANVIL_CHAIN_ID && (
        <p className="text-xs text-muted">
          If your wallet already has chain 31337, edit its RPC URL to match the app’s local network
          {localWalletRpc ? ` (${localWalletRpc})` : ""}. Then refresh the launch quote.
        </p>
      )}
      {!busy && !pending && account && !wrongNetwork && (
        <button type="button" onClick={() => setRetry((n) => n + 1)} className="text-xs text-muted underline">
          {t("review.refresh")}
        </button>
      )}
    </div>
  );
}
