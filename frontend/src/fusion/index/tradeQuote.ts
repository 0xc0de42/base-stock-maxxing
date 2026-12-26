import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract } from "ethers";
import { journalScope } from "../live/journal";
import type { Address, BlockRef } from "../live/types";
import { hashValue, parseTokenAmount, type AmountFailure, type InputFailure } from "../live/units";
import { INDEX_VAULT_ABI } from "./abi";
import { type OrderedCall } from "./orderedQuote";
import type { IndexQuote } from "./types";

import { invalidProof, quoteBacking, type BackingFailure } from "./basketBacking";
import type { QuoteContext } from "./quoteContext";
import { acceptedInput, BPS, parseSlippage, vaultInterface } from "./quoteTerms";
/** What a person typed to buy or sell shares of one portfolio. `amount` is USDC for a deposit and shares for a sale. */
interface TradeInput {
  account: Address;
  address: Address;
  amount: string;
  slippage: string;
}
type TradeFailure =
  | BackingFailure
  | AmountFailure
  | InputFailure<
      | "PORTFOLIO_UNAVAILABLE"
      | "SLIPPAGE_OUT_OF_RANGE"
      | "DEPOSIT_NOT_POSITIVE"
      | "DEPOSIT_TOO_SMALL"
      | "OVER_LIMIT"
      | "SHARES_OUT_OF_RANGE"
      | "USDC_ONLY"
      | "REDEMPTION_TOO_SMALL"
    >;
/** A quote to review, or why there is none. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type Quoted = Result<IndexQuote, TradeFailure>;
function refuseTrade(code: TradeFailure["code"], message: string): Quoted {
  return err({ code, message });
}
async function tradeBinding(ctx: QuoteContext, account: Address, block: BlockRef, deadline: bigint) {
  const binding = {
    account,
    chainId: ctx.client.manifest.chainId,
    factory: ctx.client.manifest.contracts.factory,
    block,
    deadline,
  };
  if (ctx.client.manifest.executionVersion !== 6) return binding;
  const scope = await acceptedInput(await journalScope(ctx.client, account));
  await ctx.client.unchanged(block);
  return { ...binding, scope, manifestHash: hashValue(ctx.client.manifest) };
}
function tradeCall({
  kind,
  account,
  vault,
  shares,
  limit,
  deadline,
  block,
}: {
  kind: "deposit" | "redeem";
  account: Address;
  vault: Address;
  shares: bigint;
  limit: bigint;
  deadline: bigint;
  block: BlockRef;
}): OrderedCall {
  const data = vaultInterface.encodeFunctionData(kind === "deposit" ? "depositQuote" : "redeemQuote", [
    shares,
    limit,
    deadline,
  ]);
  return {
    data,
    action: {
      kind,
      vault,
      sender: account,
      blockHash: block.hash,
      shares: String(shares),
      limit: String(limit),
      deadline: String(deadline),
    },
  };
}
export async function quoteDeposit(
  ctx: QuoteContext,
  { account, address, amount, slippage }: TradeInput,
): Promise<Quoted> {
  const market = await ctx.client.market(address, account),
    block = market.block;
  if (market.closed || !market.backingUsdc || market.supply === 0n)
    return refuseTrade("PORTFOLIO_UNAVAILABLE", "Portfolio is closed or cannot be valued.");
  const parsedBudget = parseTokenAmount(amount, 6);
  if (parsedBudget.kind === "error") return parsedBudget;
  const parsedSlippage = parseSlippage(slippage);
  if (parsedSlippage.kind === "error") return parsedSlippage;
  const budget = parsedBudget.value,
    slip = parsedSlippage.value;
  if (budget <= 0n) return refuseTrade("DEPOSIT_NOT_POSITIVE", "Enter a positive deposit.");
  if (ctx.feeEnabled) {
    let shares = (((budget * market.supply) / market.backingUsdc) * BPS) / (BPS + slip);
    const deadline = await ctx.quoteDeadline(block);
    for (let attempt = 0; attempt < 5 && shares > 0n; ++attempt) {
      const call = tradeCall({
        kind: "deposit",
        account,
        vault: address,
        shares,
        limit: budget,
        deadline,
        block,
      });
      const candidate = await quoteBacking({ ctx, market, shares, deposit: true, call });
      if (
        candidate.kind === "error" &&
        "simulationCode" in candidate.error &&
        candidate.error.simulationCode === "REVERTED"
      ) {
        await ctx.client.unchanged(block);
        shares = (shares * 95n) / 100n;
        continue;
      }
      if (candidate.kind === "error") return candidate;
      const { rows, fees, nestedFees, settlement } = candidate.value;
      if (fees.gross * (BPS + slip) <= budget * BPS) {
        await ctx.client.unchanged(block);
        const quote = ctx.quote({
          kind: "deposit",
          binding: await tradeBinding(ctx, account, block, deadline),
          to: address,
          data: call.data,
          spender: address,
          ...(settlement && { settlement, slippageBps: slip }),
          maxUsdc: budget,
          estimatedUsdc: fees.gross,
          fees,
          nestedFees,
          shares,
          rows,
        });
        return ok(quote);
      }
      shares = (shares * budget * (BPS - 1n)) / ((BPS + slip) * fees.gross);
    }
    return refuseTrade("OVER_LIMIT", "Deposit cannot fit its USDC limit including fees.");
  }
  let shares = (((budget * market.supply) / market.backingUsdc) * BPS) / (BPS + slip),
    estimated = 0n;
  const v = new Contract(address, INDEX_VAULT_ABI, ctx.client.provider);
  let rows: IndexQuote["rows"] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!shares) return refuseTrade("DEPOSIT_TOO_SMALL", "Deposit is too small.");
    const amounts: bigint[] = Array.from(await v.previewDeposit(shares, { blockTag: block.number }));
    rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
    estimated = 0n;
    for (const r of rows) estimated += await ctx.client.cost(r.token.address, r.route, r.amount, block);
    if (estimated * (BPS + slip) <= budget * BPS) break;
    // Leave one basis point for integer rounding in per-asset exact-output quotes.
    shares = (shares * budget * (BPS - 1n)) / ((BPS + slip) * estimated);
    if (attempt === 4) return refuseTrade("OVER_LIMIT", "Deposit cannot fit its USDC limit.");
  }
  const deadline = BigInt(block.timestamp + 300);
  await ctx.client.unchanged(block);
  const quote = ctx.quote({
    kind: "deposit",
    binding: {
      account,
      chainId: ctx.client.manifest.chainId,
      factory: ctx.client.manifest.contracts.factory,
      block,
      deadline,
    },
    to: address,
    data: vaultInterface.encodeFunctionData("depositQuote", [shares, budget, deadline]),
    spender: address,
    maxUsdc: budget,
    estimatedUsdc: estimated,
    shares,
    rows,
  });
  return ok(quote);
}
export async function quoteRedeem(
  ctx: QuoteContext,
  { account, address, amount, slippage }: TradeInput,
  inKind: boolean,
): Promise<Quoted> {
  const market = await ctx.client.market(address, account),
    parsedShares = parseTokenAmount(amount, 18),
    block = market.block;
  if (parsedShares.kind === "error") return parsedShares;
  const shares = parsedShares.value;
  if (!shares || shares > market.userShares)
    return refuseTrade("SHARES_OUT_OF_RANGE", "Enter shares within your wallet balance.");
  if (ctx.feeEnabled) {
    if (inKind) return refuseTrade("USDC_ONLY", "This vault settles withdrawals in USDC.");
    const deadline = await ctx.quoteDeadline(block),
      parsedSlippage = parseSlippage(slippage);
    if (parsedSlippage.kind === "error") return parsedSlippage;
    const slip = parsedSlippage.value;
    const sale = (minimum: bigint) =>
      tradeCall({ kind: "redeem", account, vault: address, shares, limit: minimum, deadline, block });
    const probe = await quoteBacking({ ctx, market, shares, deposit: false, call: sale(1n) });
    if (probe.kind === "error") return probe;
    const estimatedUsdc = probe.value.fees.gross - probe.value.fees.total;
    const minimum = (estimatedUsdc * (BPS - slip)) / BPS;
    if (minimum <= 0n) return refuseTrade("REDEMPTION_TOO_SMALL", "Redemption is too small for a USDC quote.");
    const call = sale(minimum);
    const quoted = probe.value.settlement?.ordered
      ? await quoteBacking({ ctx, market, shares, deposit: false, call })
      : probe;
    if (quoted.kind === "error") return quoted;
    const { rows, fees, nestedFees, settlement } = quoted.value;
    if (fees.gross - fees.total !== estimatedUsdc) return invalidProof();
    await ctx.client.unchanged(block);
    const quote = ctx.quote({
      kind: "redeem",
      binding: await tradeBinding(ctx, account, block, deadline),
      to: address,
      data: call.data,
      maxUsdc: 0n,
      estimatedUsdc,
      fees,
      nestedFees,
      shares,
      rows,
      ...(settlement && { settlement, slippageBps: slip }),
    });
    return ok(quote);
  }
  const amounts: bigint[] = Array.from(
    await new Contract(address, INDEX_VAULT_ABI, ctx.client.provider).previewRedeem(shares, { blockTag: block.number }),
  );
  const rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: amounts[i] }));
  let estimated = 0n;
  if (!inKind) for (const r of rows) estimated += await ctx.client.proceeds(r.token.address, r.route, r.amount, block);
  const parsedSlippage = parseSlippage(slippage);
  if (parsedSlippage.kind === "error") return parsedSlippage;
  const min = (estimated * (BPS - parsedSlippage.value)) / BPS,
    deadline = BigInt(block.timestamp + 300);
  if (!inKind && min === 0n)
    return refuseTrade("REDEMPTION_TOO_SMALL", "Redemption is too small for a USDC quote. Use return basket assets.");
  await ctx.client.unchanged(block);
  const quote = ctx.quote({
    kind: inKind ? "redeemInKind" : "redeem",
    binding: {
      account,
      chainId: ctx.client.manifest.chainId,
      factory: ctx.client.manifest.contracts.factory,
      block,
      deadline,
    },
    to: address,
    data: inKind
      ? vaultInterface.encodeFunctionData("redeemInKind", [shares, deadline])
      : vaultInterface.encodeFunctionData("redeemQuote", [shares, min, deadline]),
    maxUsdc: 0n,
    estimatedUsdc: estimated,
    shares,
    rows,
  });
  return ok(quote);
}
