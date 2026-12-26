"use client";
import { useEffect, useRef, useState } from "react";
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
import { SectionTitle } from "../ui/SectionTitle";
import { Segmented } from "../ui/Segmented";
import { TokenAvatar } from "../ui/TokenAvatar";
import { R_PANEL } from "../ui/tokens";
import type { IndexClient } from "./client";
import type { IndexQuote } from "./types";
import { INDEX_VAULT_ABI } from "./abi";
import { NestedVaultFeeNote, StrategyFeeDisclosure, VaultFeeBreakdown } from "./VaultFeeBreakdown";
import { isFeeVault, strategyFeesComplete } from "./vaultFees";
import messages from "../i18n.json";

const panel = `${R_PANEL} border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5`;
const field =
  "mt-2 h-11 w-full border border-white/15 bg-[#0A0C0B] px-3 font-mono text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]/70 disabled:opacity-50";
const caption = "font-mono text-[11px] font-bold uppercase tracking-wider text-[#9BA19A]";
const vaultInterface = new Interface(INDEX_VAULT_ABI);
interface ActionCopy {
  tab: string;
  amount: string;
  amountLabel: string;
  confirm: string;
  note: string;
}
const DEPOSIT_COPY: Record<"deposit" | "redeem", ActionCopy> = {
  deposit: {
    tab: "Deposit",
    amount: "USDC amount (maximum)",
    amountLabel: "Deposit USDC amount",
    confirm: "Confirm deposit",
    note: "Shares are minted after buying proportional backing. Unspent USDC is returned.",
  },
  redeem: {
    tab: "Redeem",
    amount: "Shares to redeem",
    amountLabel: "Shares to redeem",
    confirm: "Confirm redemption",
    note: "Redeemed shares are burned. Execution fees and slippage affect USDC received.",
  },
};
/** Fee vaults settle both directions in USDC and charge the vault's own fee on each. */
const FEE_VAULT_COPY: typeof DEPOSIT_COPY = {
  deposit: {
    tab: "Buy with USDC",
    amount: "USDC to spend (maximum, fee included)",
    amountLabel: "USDC to spend",
    confirm: "Confirm buy",
    note: "The buy fee comes out of your USDC. The rest buys proportional backing and mints your shares. Unspent USDC is returned.",
  },
  redeem: {
    tab: "Sell to USDC",
    amount: "Shares to sell",
    amountLabel: "Shares to sell",
    confirm: "Confirm sale",
    note: "Your shares are burned and their backing is sold for USDC. The sell fee comes out of the proceeds.",
  },
};

export interface OriginalIndexDetailProps {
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
const PHASE_LABEL: Record<Exclude<ActionPhase, "idle">, string> = {
  quoting: "Getting quote…",
  checking: "Checking…",
  wallet: "Confirm in your wallet",
  confirming: "Confirming…",
};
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
  const strategyVault = client.manifest.executionVersion === 6;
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
  // A fee vault quote can be signed only after its actual fees, including any strategy credits, have been shown.
  const reviewedFees = strategyVault && !strategyFeesComplete(quote?.fees) ? undefined : quote?.fees;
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
          return stop("Wallet changed. Review this action again.");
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
  const copy = feeVault ? FEE_VAULT_COPY : DEPOSIT_COPY;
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
    ? { label: PHASE_LABEL[phase], disabled: true }
    : wrongNetwork
      ? { label: "Switch to Base", disabled: false, run: onSwitchNetwork }
      : !wallet
        ? { label: connecting ? "Connecting…" : "Connect wallet", disabled: connecting, run: onConnect }
        : !account
          ? { label: "Connecting…", disabled: true }
          : {
              label: quote ? copy[side].confirm : "Review quote",
              disabled: feesMissing,
              run: () =>
                quote
                  ? startTransactionAction("portfolio-trade", execute)
                  : startTransactionAction("portfolio-quote", prepare),
            };
  const usdc = (raw?: bigint, up = false, places?: number) => (
    <Amount raw={raw} token={snapshot.quote} up={up} places={places} />
  );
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
      <BackButton onBack={onBack} />
      {error && (
        <p role="alert" className="border border-red-400/20 bg-red-400/5 p-3 text-sm text-red-200">
          {error}
        </p>
      )}
      <section className={panel}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <TokenAvatar
              seed={token.address}
              symbol={token.symbol}
              size="md"
              src={image(token.address)}
              pending={assetsPending}
            />
            <div className="min-w-0">
              <h2 className="text-2xl font-black">{token.symbol}</h2>
              <p>{token.name}</p>
              <AddressText address={vault} href={fork ? undefined : `${BLOCK_EXPLORER_URL}/address/${vault}`} />
            </div>
          </div>
          <div className="text-right">
            <p className={caption}>Backing per share</p>
            <p className="font-mono text-xl font-bold">{usdc(mark?.navQuote, false, 6)}</p>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06] sm:grid-cols-3">
          {(
            [
              ["Basket spot value", usdc(mark?.backingQuote)],
              ["Outstanding shares", <Amount key="outstanding" raw={market.outstanding} token={token} />],
              ["Your shares", <Amount key="yours" raw={userShares} token={token} />],
            ] as const
          ).map(([name, value]) => (
            <div key={name} className="min-w-0 bg-[#0A0C0B] p-3">
              <dt className={caption}>{name}</dt>
              <dd className="mt-1 break-words font-mono text-sm font-bold">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className={`${panel} lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1`}>
          <SectionTitle n={1} wide={2} title={feeVault ? "Buy and sell" : "Deposit and redeem"} />
          {market.closed ? (
            <p className="mt-3 text-sm text-[#9BA19A]">All shares were redeemed. This portfolio is closed.</p>
          ) : (
            <>
              <div className="mt-3">
                <Segmented
                  label="Action"
                  disabled={busy}
                  value={side}
                  onChange={setAction}
                  options={[
                    { id: "deposit", label: copy.deposit.tab },
                    { id: "redeem", label: copy.redeem.tab },
                  ]}
                />
              </div>
              {!feeVault && mode !== "deposit" && (
                <label className="mt-4 flex items-center gap-2 text-xs text-[#9BA19A]">
                  <input
                    type="checkbox"
                    checked={mode === "redeemInKind"}
                    disabled={busy}
                    onChange={(e) => setAction(e.target.checked ? "redeemInKind" : "redeem")}
                  />
                  Receive basket assets instead of USDC
                </label>
              )}
              <label className="mt-5 block text-xs text-[#9BA19A]">
                {copy[side].amount}
                <input
                  aria-label={copy[side].amountLabel}
                  value={amount}
                  inputMode="decimal"
                  disabled={busy}
                  onChange={(e) => setAmount(e.target.value)}
                  className={field}
                />
              </label>
              {mode !== "redeemInKind" && (
                <label className="mt-4 block text-xs text-[#9BA19A]">
                  Slippage (%)
                  <input
                    aria-label="Action slippage percent"
                    inputMode="decimal"
                    className={field}
                    value={slippage}
                    disabled={busy}
                    onChange={(e) => setSlippage(e.target.value)}
                  />
                </label>
              )}
              {quote && reviewedFees && quote.kind !== "redeemInKind" && (
                <div className="mt-5 space-y-3">
                  <VaultFeeBreakdown kind={quote.kind} fees={reviewedFees} />
                  <NestedVaultFeeNote quote={quote} />
                  {strategyVault && <StrategyFeeDisclosure />}
                </div>
              )}
              {feesMissing && (
                <p role="alert" className="mt-4 text-xs text-[#F0B90B]">
                  {strategyVault
                    ? messages.en["vaultFee.v6.tradeMismatch"]
                    : "This quote has no fee breakdown. Change the amount or slippage to request a new quote."}
                </p>
              )}
              {quote && (
                <dl className="mt-5 space-y-3 border-t border-white/[0.08] pt-4 text-xs">
                  {!feeVault && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#9BA19A]">
                        {mode === "deposit" ? "Estimated purchase" : "Estimated return"}
                      </dt>
                      <dd className="font-mono">
                        {mode === "redeemInKind" ? "Basket assets" : usdc(quote.estimatedUsdc)}
                      </dd>
                    </div>
                  )}
                  {mode === "deposit" && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#9BA19A]">Maximum spend</dt>
                      <dd className="font-mono">{usdc(quote.maxUsdc, true)}</dd>
                    </div>
                  )}
                  {minReturn !== undefined && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#9BA19A]">{feeVault ? "Minimum received after fee" : "Minimum received"}</dt>
                      <dd className="font-mono">{usdc(minReturn)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <dt className="text-[#9BA19A]">
                      {mode === "deposit" ? "Shares minted" : feeVault ? "Shares sold" : "Shares redeemed"}
                    </dt>
                    <dd className="break-all text-right font-mono">
                      <Amount raw={quote.shares} token={token} />
                    </dd>
                  </div>
                  {quote.rows.map((row) => (
                    <div key={row.token.address} className="flex justify-between gap-3">
                      <dt className="text-[#9BA19A]">{row.token.symbol}</dt>
                      <dd className="break-all text-right font-mono">
                        <Amount raw={row.amount} token={row.token} />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {progress && (
                <p role="status" className="mt-4 break-all text-xs text-[#B8F78A]">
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
              <p className="mt-3 text-xs leading-5 text-[#9BA19A]">{copy[side].note} Gas is additional.</p>
            </>
          )}
        </section>
        <section className={`${panel} lg:col-start-1 lg:row-start-1`}>
          <SectionTitle n={2} wide={1} title="Vault backing" />
          <ul className="mt-3 divide-y divide-white/[0.06]">
            {market.assets.map((asset, i) => (
              <li key={asset.address} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <div className="flex min-w-0 items-center gap-3">
                  <TokenAvatar
                    seed={asset.address}
                    symbol={asset.symbol}
                    size="xs"
                    src={image(asset.address)}
                    pending={assetsPending}
                  />
                  <div className="min-w-0">
                    {asset.name}
                    <p className="font-mono text-xs text-[#9BA19A]">
                      <Amount raw={market.collateral[i]} token={asset} />
                    </p>
                    <AddressText address={asset.address} {...link(asset.address)} />
                  </div>
                </div>
                <span className="font-mono">{usdc(mark?.assetValuesQuote[i])}</span>
              </li>
            ))}
            {retainedFees > 0n && (
              <li className="flex justify-between gap-3 py-3 text-sm">
                <div className="min-w-0">
                  USDC retained from fees
                  <p className="text-xs text-[#9BA19A]">
                    Held for all shares. Counted in spot value and backing per share.
                  </p>
                </div>
                <span className="shrink-0 font-mono">{usdc(retainedFees)}</span>
              </li>
            )}
          </ul>
          <p className="mt-3 text-xs leading-5 text-[#9BA19A]">
            Shares represent proportional ownership of this basket. Basket spot values are indicative; they are not
            redemption quotes.
          </p>
        </section>
      </div>
    </div>
  );
}
