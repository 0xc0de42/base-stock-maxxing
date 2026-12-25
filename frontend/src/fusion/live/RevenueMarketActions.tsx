"use client";
import { useEffect, useState, type ReactNode } from "react";
import { Alert } from "@/src/ui";
import { Amount } from "../ui/Amount";
import { ReviewedMarketAction, type MarketActionHost } from "./ReviewedMarketAction";
import { Field, Panel } from "./components";
import { tokenAmount } from "./h0";
import type { ActionRequest, Address, HolderRewards, LiveMarket, LiveSnapshot, Venue } from "./types";
import { errorMessage, parseTokenAmount, requireRaw, sameAddress } from "./units";

type Props = MarketActionHost & { market: LiveMarket };

function Action({
  host,
  title,
  blocker,
  request,
  children,
}: {
  host: Props;
  title: string;
  blocker?: string;
  request(): ActionRequest;
  children: ReactNode;
}) {
  const prepare = (account: Address) => {
    if (blocker) throw new Error(blocker);
    return host.backend.prepareAction(account, request());
  };
  return (
    <details className="border-t border-white/10 py-3">
      <summary className="cursor-pointer font-semibold">{title}</summary>
      <fieldset disabled={!!blocker} className="mt-3 min-w-0 space-y-3">
        <ReviewedMarketAction {...host} vault={host.market.vault} prepare={prepare}>
          {children}
          {blocker && <Alert tone="warning">{blocker}</Alert>}
        </ReviewedMarketAction>
      </fieldset>
    </details>
  );
}

function StrategyAction({ host, kind }: { host: Props; kind: "accumulate" | "retire" }) {
  const { market, snapshot } = host;
  const [input, setInput] = useState("");
  const accumulate = kind === "accumulate";
  const allocation = accumulate ? "accumulation" : "retirement";
  const last = accumulate ? market.lastAccumulation : market.lastRetirement;
  const remaining = Math.max(0, last + 1800 - snapshot.block.timestamp);
  const cash = (accumulate ? market.accumulationCash : market.retirementCash) + market.pending[allocation];
  const minimum = market.revenue.minStrategyQuote;
  const quote = (value: bigint) => <Amount raw={value} token={snapshot.quote} />;
  const blocker = !market.revenue[allocation]
    ? "This strategy has no revenue allocation."
    : !market.outstanding
      ? "This strategy requires outstanding shares."
      : cash < minimum
        ? "Available strategy cash is below the minimum spend."
        : remaining
          ? "Prepare after the cooldown expires onchain."
          : undefined;
  const request = (): ActionRequest => {
    if (accumulate)
      return {
        kind,
        vault: market.vault,
        scaleWad: requireRaw(parseTokenAmount(input, 18), "Basket expansion factor"),
      };
    const budget = requireRaw(parseTokenAmount(input, snapshot.quote.decimals), "Retirement budget");
    if (budget < minimum || budget > cash)
      throw new Error(
        `Enter a budget from ${tokenAmount(minimum, snapshot.quote)} to ${tokenAmount(cash, snapshot.quote)}.`,
      );
    return { kind, vault: market.vault, budget };
  };
  return (
    <Action
      host={host}
      title={accumulate ? "Accumulate basket assets" : "Retire shares into inventory"}
      blocker={blocker}
      request={request}
    >
      <p>
        Available {quote(cash)} · Minimum spend {quote(minimum)}
      </p>
      <p>30-minute cooldown · {remaining ? `${remaining}s remaining at block ${snapshot.block.number}` : "elapsed"}</p>
      <p>
        The review checks the independent V3 pool for{" "}
        {accumulate ? "each non-settlement basket asset" : market.token.symbol} against {snapshot.quote.symbol}. It
        requires 30 minutes of price history, a latest observation within one hour, spot within 2% of the average, and
        enough liquidity for the trade.
      </p>
      <Field
        label={accumulate ? "Basket expansion factor" : `Retirement budget (${snapshot.quote.symbol})`}
        value={input}
        onChange={setInput}
        hint={
          accumulate
            ? "0.001 buys 0.1% of each recorded balance. Every purchase must reach one raw unit and total spending must reach the minimum."
            : "The vault buys shares with retirement cash and returns them to inventory."
        }
      />
    </Action>
  );
}

type ReadResult<T> = { block: string; value?: T; error?: string };
function readAt<T>(block: LiveSnapshot["block"], promise: Promise<T>): Promise<ReadResult<T>> {
  return promise.then(
    (value) => ({ block: block.hash, value }),
    (cause) => ({ block: block.hash, error: errorMessage(cause) }),
  );
}

/** Earning eligibility and an already accrued payout are different states.
 * The venue's fresh rewardClaim validation remains the execution authority. */
export function holderRewardClaimBlocker(venue: Venue, rewards: HolderRewards): string | undefined {
  if (venue === "clanker") {
    const restriction = rewards.warnings?.find((w) =>
      ["DIVIDENDS_DISABLED", "DIVIDEND_EXCLUDED", "DIVIDEND_REDIRECTED"].includes(w.code),
    );
    if (restriction) return restriction.message;
    if (rewards.excluded) return "The tracker excludes this wallet.";
  }
  return rewards.rewards.some((row) => row.amount > 0n) ? undefined : "This wallet has no claimable holder rewards.";
}

export function RevenueMarketActions(host: Props) {
  const { backend, snapshot, market, account, wrongNetwork } = host;
  const [native, setNative] = useState<ReadResult<bigint>>();
  const [holder, setHolder] = useState<ReadResult<HolderRewards>>();
  const { block } = snapshot;
  const scopedAccount =
    account && snapshot.account && sameAddress(account, snapshot.account) && !wrongNetwork ? account : undefined;
  useEffect(() => {
    let current = true;
    void readAt(block, backend.provider.getBalance(market.vault, block.number)).then((result) => {
      if (current) setNative(result);
    });
    if (scopedAccount && backend.venue?.readRewards) {
      void readAt(
        block,
        backend.venue.readRewards(
          {
            provider: backend.provider,
            manifest: backend.manifest,
            account: scopedAccount,
            block,
            deployments: backend.deployments,
          },
          market.token.address,
          block,
        ),
      ).then((result) => {
        if (current) setHolder(result);
      });
    }
    return () => {
      current = false;
    };
  }, [backend, block.hash, block.number, block.timestamp, market.vault, market.token.address, scopedAccount]);

  const nativeRead = native?.block === block.hash ? native : undefined;
  const holderRead = scopedAccount && holder?.block === block.hash ? holder : undefined;
  const rewards = holderRead?.value;
  const rewardBlocker = !scopedAccount
    ? "Connect the earning wallet on the configured network."
    : !backend.venue?.readRewards || !backend.venue.rewardClaim
      ? "Holder rewards are unavailable for this venue."
      : holderRead?.error ||
        (!rewards ? "Reading holder rewards…" : holderRewardClaimBlocker(backend.manifest.venue, rewards));
  const quote = (value: bigint | null) => <Amount raw={value} token={snapshot.quote} />;
  const credit = market.creatorCredit + market.pending.creator;
  const pending = market.pending.creator + market.pending.accumulation + market.pending.retirement;
  const vault = market.vault;
  return (
    <Panel title="Revenue and treasury" className="space-y-2 text-sm leading-5">
      <p>
        Settlement asset · {snapshot.quote.symbol}{" "}
        <span className="block break-all font-mono text-xs">{snapshot.quote.address}</span>
      </p>
      <p>
        Any connected wallet can collect revenue, forward creator funds or run an enabled strategy. Creator payments
        always go to <span className="break-all font-mono">{market.creator}</span>.
      </p>
      <Action
        host={host}
        title="Collect venue revenue"
        request={() => ({ kind: "claimRevenue", vault })}
        blocker={
          market.unclaimedRevenue === null
            ? "Venue escrow balance unavailable."
            : !market.unclaimedRevenue && !pending
              ? "No revenue to collect or allocate."
              : undefined
        }
      >
        <p>Collect {quote(market.unclaimedRevenue)} from venue escrow and allocate the vault’s received revenue.</p>
      </Action>
      <Action
        host={host}
        title="Forward creator credit"
        request={() => ({ kind: "forwardRevenue", vault })}
        blocker={!credit ? "No creator credit to forward." : undefined}
      >
        <p>Forward {quote(credit)} to the creator, including their share of revenue already received by the vault.</p>
      </Action>
      <Action
        host={host}
        title="Forward vault ETH"
        request={() => ({ kind: "forwardNativeRevenue", vault })}
        blocker={
          nativeRead?.error ||
          (nativeRead?.value === undefined
            ? "Reading vault ETH balance…"
            : !nativeRead.value
              ? "The vault has no ETH to forward."
              : undefined)
        }
      >
        <p>
          Forward the vault’s full ETH balance (
          <Amount raw={nativeRead?.value} token={{ symbol: "ETH", decimals: 18 }} />) to the creator.
        </p>
      </Action>
      <Action
        host={host}
        title="Claim holder rewards"
        request={() => ({ kind: "claimRewards", vault })}
        blocker={rewardBlocker}
      >
        <p>
          The tracker pays the connected wallet’s accrued rewards. The review verifies the tracker and payout recipient.
        </p>
        {rewards?.rewards.map((row) => (
          <p key={row.token.address} className="break-words">
            Claimable · <Amount raw={row.amount} token={row.token} />
          </p>
        ))}
        {rewards?.eligible !== undefined && <p>Currently earning rewards · {rewards.eligible ? "Yes" : "No"}</p>}
        {rewards?.warnings
          ?.filter((w) => w.message !== rewardBlocker)
          .map((w) => (
            <Alert key={w.code} tone="warning">
              {w.message}
            </Alert>
          ))}
      </Action>
      <StrategyAction kind="accumulate" host={host} />
      <StrategyAction kind="retire" host={host} />
    </Panel>
  );
}
