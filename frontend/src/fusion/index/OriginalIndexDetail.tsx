"use client";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Interface, type Signer } from "ethers";
import { none, type AssetRow } from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID, BLOCK_EXPLORER_URL, CLANKER_TOKEN_PAGE_URL } from "../../config/constants";
import { rowImage } from "../assetTable/cells";
import { BackButton } from "../detail/BackButton";
import { MEGA_BUTTON } from "../create/LaunchFrame";
import { startTransactionAction } from "../live/transactionAction";
import { marketMark } from "../live/valuation";
import type { QuickBuyProgress } from "../live/types";
import type { Address, LiveMarket, LiveSnapshot } from "../live/types";
import { errorMessage, formatTokenAmount } from "../live/units";
import type { WalletAnswer, WalletSession } from "../live/walletFailure";
import { portfolioPath } from "../shell/navigation";
import { AddressText } from "../ui/AddressText";
import { Amount } from "../ui/Amount";
import { cx } from "../ui/classNames";
import { SectionTitle } from "../ui/SectionTitle";
import { Segmented } from "../ui/Segmented";
import { TokenAvatar } from "../ui/TokenAvatar";
import { R_PANEL } from "../ui/tokens";
import type { IndexClient } from "./client";
import type { IndexQuote } from "./types";
import { INDEX_VAULT_ABI } from "./abi";
import { NestedVaultFeeNote, VaultFeeBreakdown } from "./VaultFeeBreakdown";
import { feesComplete, isFeeVault } from "./vaultFees";
import type { Ui } from "../shell/context";

const panel = `${R_PANEL} border border-white/[0.08] bg-panel p-4 sm:p-5`;
const field =
  "mt-2 h-11 w-full border border-white/15 bg-panel px-3 font-mono text-sm text-white outline-none focus:border-accent/70 disabled:opacity-50";
const caption = "font-mono text-micro font-bold uppercase tracking-wider text-muted";
const vaultInterface = new Interface(INDEX_VAULT_ABI);
/** Copy per side. Fee vaults settle both directions in USDC and charge the vault's own fee on each. */
const COPY = {
  basic: { deposit: "market.deposit", redeem: "market.redeem" },
  fee: { deposit: "market.buy", redeem: "market.sell" },
} as const;

export interface OriginalIndexDetailProps {
  t: Ui["t"];
  client: IndexClient;
  snapshot: LiveSnapshot;
  market: LiveMarket;
  account?: Address;
  wrongNetwork: boolean;
  signer(): Promise<WalletAnswer<Signer>>;
  session(): Promise<WalletAnswer<WalletSession>>;
  onBack(): void;
  onConfirmed(): Promise<void>;
  /** Optional decoration for the portfolio and its backing assets, keyed by lowercase token address. */
  assets?: ReadonlyMap<string, AssetRow>;
  /** Images may still arrive, so an asset without one shows a plain tile. */
  assetsPending?: boolean;
  onOpen?(token: Address): void;
  onConnect(): void;
  connecting?: boolean;
  onSwitchNetwork(): void;
}

/** What the action button is waiting for, named by who has to act next. */
type ActionPhase = "idle" | "quoting" | "checking" | "wallet" | "confirming";
function actionPhase(stage: QuickBuyProgress["stage"]): Exclude<ActionPhase, "idle"> {
  switch (stage) {
    case "approving":
    case "writing":
      return "wallet";
    case "approval_confirming":
    case "confirming":
      return "confirming";
    default:
      return "checking";
  }
}

/** Deposit-model content inside the existing Fusion detail slot and visual system. */
export function OriginalIndexDetail({
  t,
  client,
  snapshot,
  market,
  account: wallet,
  wrongNetwork,
  signer,
  session,
  onBack,
  onConfirmed,
  assets,
  assetsPending = false,
  onOpen,
  onConnect,
  connecting = false,
  onSwitchNetwork,
}: OriginalIndexDetailProps) {
  const { vault, token } = market;
  const valuation = marketMark(snapshot, market);
  const mark = valuation.kind === "some" ? valuation.value : undefined;
  const feeVault = isFeeVault(client);
  const retainedFees = market.valuation?.strategyCashQuote ?? 0n;
  const walletMatches = wallet?.toLowerCase() === snapshot.account?.toLowerCase();
  const account = walletMatches ? wallet : undefined;
  const userShares = walletMatches ? market.userShares : undefined;
  const [error, setError] = useState(""),
    [progress, setProgress] = useState("");
  const [mode, setMode] = useState<"deposit" | "redeem" | "redeemInKind">("deposit");
  const [amount, setAmount] = useState("100"),
    [slippage, setSlippage] = useState("1");
  const [quote, setQuote] = useState<IndexQuote>(),
    [phase, setPhase] = useState<ActionPhase>("idle");
  const busy = phase !== "idle";
  const generation = useRef(0),
    lock = useRef(false);
  const reviewedFees = feesComplete(quote?.fees) ? quote.fees : undefined;
  const feesMissing = feeVault && !!quote && !reviewedFees;
  // New heads update the display without replacing the user's reviewed transaction.
  useEffect(() => {
    setQuote(undefined);
    return () => {
      generation.current++;
    };
  }, [client, vault, account, wrongNetwork, mode, amount, slippage]);
  const prepare = async () => {
    if (!account || wrongNetwork || lock.current) return;
    lock.current = true;
    setPhase("quoting");
    setError("");
    setProgress("");
    const current = ++generation.current;
    try {
      const next =
        mode === "deposit"
          ? await client.prepareDeposit(account, vault, amount, slippage)
          : await client.prepareRedeem({
              account,
              address: vault,
              sharesText: amount,
              slippage,
              inKind: mode === "redeemInKind",
            });
      if (current === generation.current) setQuote(next);
    } catch (e) {
      if (current === generation.current) setError(errorMessage(e));
    } finally {
      lock.current = false;
      setPhase("idle");
    }
  };
  const execute = async () => {
    if (!quote || feesMissing || !account || wrongNetwork || lock.current) return;
    lock.current = true;
    setPhase("checking");
    setError("");
    const stop = (message: string) => {
      setError(message);
      setQuote(undefined);
    };
    try {
      try {
        const active = await session();
        if (active.kind === "error") return stop(active.error.message);
        if (active.value.account.toLowerCase() !== quote.binding.account.toLowerCase())
          return stop(t("market.walletChanged"));
        const wallet = await signer();
        if (wallet.kind === "error") return stop(wallet.error.message);
        await client.execute({
          q: quote,
          signer: wallet.value,
          progress: setProgress,
          isCurrent: active.value.isCurrent,
          observe: (update) => setPhase(actionPhase(update.stage)),
        });
      } catch (e) {
        // Not confirmed: clear any stale approval or signing prompt along with the reviewed quote.
        setProgress("");
        return stop(errorMessage(e));
      }
      // Confirmed: keep the confirmed hash in progress even if the refresh below fails.
      setQuote(undefined);
      try {
        await onConfirmed();
      } catch (e) {
        setError(errorMessage(e));
      }
    } finally {
      lock.current = false;
      setPhase("idle");
    }
  };
  const side = mode === "deposit" ? "deposit" : "redeem";
  const copy = (of: "deposit" | "redeem", part: "tab" | "amount" | "amountLabel" | "confirm" | "note") =>
    t(`${COPY[feeVault ? "fee" : "basic"][of]}.${part}`);
  const minReturn =
    quote?.kind === "redeem"
      ? (vaultInterface.decodeFunctionData("redeemQuote", quote.data).minQuote as bigint)
      : undefined;
  const setAction = (next: typeof mode) => {
    setMode(next);
    setAmount(next === "deposit" ? "100" : formatTokenAmount(userShares ?? 0n, token.decimals));
    setError("");
    setProgress("");
  };
  // The button always names the next step, so a missing wallet or wrong network is an action rather than a dead end.
  const primary = busy
    ? { label: t(`market.phase.${phase}`), disabled: true }
    : wrongNetwork
      ? { label: t("market.switchBase"), disabled: false, run: onSwitchNetwork }
      : !wallet
        ? { label: t(connecting ? "load.connecting" : "wallet.connect"), disabled: connecting, run: onConnect }
        : !account
          ? { label: t("load.connecting"), disabled: true }
          : {
              label: quote ? copy(side, "confirm") : t("market.review"),
              disabled: feesMissing,
              run: () =>
                quote
                  ? startTransactionAction("portfolio-trade", execute)
                  : startTransactionAction("portfolio-quote", prepare),
            };
  const usdc = (raw?: bigint, up = false, places?: number) => (
    <Amount raw={raw} token={snapshot.quote} up={up} places={places} />
  );
  const line = (label: string, value: ReactNode, strong = false) => (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className={cx("min-w-0 break-words text-right font-mono", strong && "text-base font-bold")}>{value}</dd>
    </div>
  );
  /** What part of the basket's spot value a holding makes up. Unknown while any holding has no price. */
  const weight = (i: number) => {
    const values = mark?.assetValuesQuote;
    if (!values || values.some((value) => value === undefined)) return undefined;
    const sum = values.reduce<bigint>((total, value) => total + (value ?? 0n), 0n);
    return sum > 0n ? Number(((values[i] ?? 0n) * 10_000n) / sum) / 100 : undefined;
  };
  const image = (address: string) => {
    const row = assets?.get(address.toLowerCase());
    const listed = row ? rowImage(row) : none<string>();
    return listed.kind === "some" ? listed.value : undefined;
  };
  const fork =
    snapshot.chainId !== BASE_CHAIN_ID || [...(assets?.values() ?? [])].some((row) => row.execution.kind === "fork");
  /** Fork-only addresses have no public page, so nothing unrecognized is ever linked out from a fork. */
  const link = (address: Address) => {
    const row = assets?.get(address.toLowerCase());
    if (row?.classification === "fusion-portfolio")
      return { href: portfolioPath(address), onOpen: onOpen && (() => onOpen(address)) };
    if (row?.provenance.includes("clanker")) return { href: `${CLANKER_TOKEN_PAGE_URL}${address}` };
    if (!fork || row?.classification === "stock-token") return { href: `${BLOCK_EXPLORER_URL}/address/${address}` };
    return {};
  };
  return (
    <div className="space-y-4" data-snapshot-block={snapshot.block.number}>
      {error && (
        <p role="alert" className="border border-red-400/20 bg-red-400/5 p-3 text-sm text-red-200">
          {error}
        </p>
      )}
      <section className={cx(panel, "pt-2 sm:pt-3")}>
        <BackButton t={t} onBack={onBack} />
        <div className="mt-1 flex flex-wrap items-start justify-between gap-4 lg:mt-2">
          <div className="flex min-w-0 items-start gap-3">
            <TokenAvatar
              seed={token.address}
              symbol={token.symbol}
              size="md"
              src={image(token.address)}
              pending={assetsPending}
            />
            <div className="min-w-0">
              <h2 className="text-3xl font-black leading-none">{token.symbol}</h2>
              <p className="mt-1 text-muted">{token.name}</p>
              <AddressText address={vault} href={fork ? undefined : `${BLOCK_EXPLORER_URL}/address/${vault}`} />
            </div>
          </div>
          <div className="max-sm:w-full sm:text-right">
            <p className={caption}>{t("market.perShare")}</p>
            <p className="mt-1 font-mono text-3xl font-black leading-none sm:text-4xl">
              {usdc(mark?.navQuote, false, 6)}
            </p>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06] sm:grid-cols-3">
          {(
            [
              [t("market.spot"), usdc(mark?.backingQuote)],
              [t("market.outstanding"), <Amount key="outstanding" raw={market.outstanding} token={token} />],
              [t("market.yours"), <Amount key="yours" raw={userShares} token={token} />],
            ] as const
          ).map(([name, value]) => (
            <div key={name} className="min-w-0 bg-panel p-3 last:col-span-2 sm:last:col-span-1">
              <dt className={caption}>{name}</dt>
              <dd className="mt-1 break-words font-mono text-lg font-bold">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className={`${panel} lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1`}>
          <SectionTitle title={t(feeVault ? "market.trade" : "market.tradeDeposit")} />
          {market.closed ? (
            <p className="mt-3 text-sm text-muted">{t("market.closed")}</p>
          ) : (
            <>
              <div className="mt-3">
                <Segmented
                  label={t("market.action")}
                  disabled={busy}
                  value={side}
                  onChange={setAction}
                  options={[
                    { id: "deposit", label: copy("deposit", "tab"), trade: "buy" },
                    { id: "redeem", label: copy("redeem", "tab") },
                  ]}
                />
              </div>
              {!feeVault && mode !== "deposit" && (
                <label className="mt-4 flex items-center gap-2 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={mode === "redeemInKind"}
                    disabled={busy}
                    onChange={(e) => setAction(e.target.checked ? "redeemInKind" : "redeem")}
                  />
                  {t("market.inKind")}
                </label>
              )}
              <label className="mt-5 block text-xs text-muted">
                {copy(side, "amount")}
                <input
                  data-fusion-amount=""
                  aria-label={copy(side, "amountLabel")}
                  value={amount}
                  inputMode="decimal"
                  disabled={busy}
                  onChange={(e) => setAmount(e.target.value)}
                  className={field}
                />
              </label>
              {mode !== "redeemInKind" && (
                <label className="mt-4 block text-xs text-muted">
                  {t("market.slippage")}
                  <input
                    aria-label={t("market.slippageLabel")}
                    inputMode="decimal"
                    className={field}
                    value={slippage}
                    disabled={busy}
                    onChange={(e) => setSlippage(e.target.value)}
                  />
                </label>
              )}
              {/* What the trade costs and returns comes first, then its fees, then the basket's own amounts. */}
              {quote && (
                <dl className="mt-5 space-y-2 border-t border-white/[0.08] pt-4 text-sm">
                  {!feeVault &&
                    line(
                      t(mode === "deposit" ? "market.estPurchase" : "market.estReturn"),
                      mode === "redeemInKind" ? t("market.basketAssets") : usdc(quote.estimatedUsdc),
                    )}
                  {mode === "deposit" && line(t("market.maxSpend"), usdc(quote.maxUsdc, true), true)}
                  {minReturn !== undefined && line(t(feeVault ? "market.minFee" : "market.min"), usdc(minReturn), true)}
                  {line(
                    t(mode === "deposit" ? "market.minted" : feeVault ? "market.sold" : "market.redeemed"),
                    <Amount raw={quote.shares} token={token} />,
                    true,
                  )}
                </dl>
              )}
              {quote && reviewedFees && quote.kind !== "redeemInKind" && (
                <div className="mt-4 space-y-3">
                  <VaultFeeBreakdown t={t} kind={quote.kind} fees={reviewedFees} />
                  <NestedVaultFeeNote t={t} quote={quote} />
                </div>
              )}
              {feesMissing && (
                <p role="alert" className="mt-4 text-xs text-warning">
                  {t("vaultFee.tradeMismatch")}
                </p>
              )}
              {quote && quote.rows.length > 0 && (
                <div className="mt-4 text-xs">
                  <h4 className="font-semibold">{t(mode === "deposit" ? "market.bought" : "market.taken")}</h4>
                  <dl className="mt-2 space-y-2">
                    {quote.rows.map((row) => (
                      <Fragment key={row.token.address}>
                        {line(row.token.symbol, <Amount raw={row.amount} token={row.token} />)}
                      </Fragment>
                    ))}
                  </dl>
                </div>
              )}
              {progress && (
                <p role="status" className="mt-4 break-all text-xs text-up">
                  {progress}
                </p>
              )}
              <button
                type="button"
                data-fusion-mega=""
                className={`${MEGA_BUTTON} mt-5 w-full justify-center disabled:cursor-not-allowed disabled:opacity-50`}
                disabled={primary.disabled}
                aria-busy={busy}
                onClick={primary.run}
              >
                {primary.label}
              </button>
              <p className="mt-3 text-xs leading-5 text-muted">
                {copy(side, "note")} {t("market.gas")}
              </p>
            </>
          )}
        </section>
        <section className={`${panel} lg:col-start-1 lg:row-start-1`}>
          <SectionTitle title={t("market.backing")} />
          <ul className="mt-3 divide-y divide-white/[0.06]">
            {market.assets.map((asset, i) => (
              <li key={asset.address} className="flex items-center justify-between gap-3 py-3 text-sm">
                <div className="flex min-w-0 items-center gap-3">
                  <TokenAvatar
                    seed={asset.address}
                    symbol={asset.symbol}
                    size="xs"
                    src={image(asset.address)}
                    pending={assetsPending}
                  />
                  <div className="min-w-0">
                    <span className="text-base font-semibold">{asset.name}</span>
                    <div className="flex flex-wrap items-center gap-x-3 font-mono text-xs text-muted">
                      <Amount raw={market.collateral[i]} token={asset} />
                      <AddressText address={asset.address} {...link(asset.address)} />
                    </div>
                  </div>
                </div>
                <span className="shrink-0 text-right font-mono">
                  {weight(i) === undefined ? null : (
                    <span className="block text-lg font-bold leading-tight">{weight(i)?.toFixed(1)}%</span>
                  )}
                  <span className="text-muted">{usdc(mark?.assetValuesQuote[i])}</span>
                </span>
              </li>
            ))}
            {retainedFees > 0n && (
              <li className="flex justify-between gap-3 py-3 text-sm">
                <div className="min-w-0">
                  {t("market.retained")}
                  <p className="text-xs text-muted">{t("market.retainedNote")}</p>
                </div>
                <span className="shrink-0 font-mono">{usdc(retainedFees)}</span>
              </li>
            )}
          </ul>
          <p className="mt-3 text-xs leading-5 text-muted">{t("market.indicative")}</p>
        </section>
      </div>
    </div>
  );
}
