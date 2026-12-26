import { hashValue } from "../live/units";
import { err, ok, type Result, type NestedSimulation } from "@fusion/catalog-contracts";
import { ANVIL_CHAIN_ID } from "../../config/constants";
import { previewStrategyFees } from "../live/strategyReview";
import type { Address, BlockRef } from "../live/types";
import { nestedVaultFees, vaultFeeQuote, vaultGross, type VaultFeePolicy } from "./feePolicy";
import { checkEnvelope, checkInvocation, type OrderedCall } from "./orderedQuote";
import { simulationReasons } from "./requestSimulation";
import { checkStrategyLiquidity } from "./strategyLiquidity";
import type { ChildSettlement, IndexFeeQuote, IndexMarket, IndexQuote } from "./types";

import type { QuoteContext } from "./quoteContext";
import { acceptedInput } from "./quoteTerms";
interface Backing {
  address: Address;
  shares: bigint;
  rows: IndexQuote["rows"];
  cash: bigint;
  supply: bigint;
  config: VaultFeePolicy;
}
export type BackingFailure = {
  code: "INCOMPLETE" | "SHARED_LIQUIDITY" | "DEPOSIT_TOO_SMALL";
  message: string;
  simulationCode?: keyof typeof simulationReasons;
};
export function invalidProof(): Result<never, BackingFailure> {
  return err({
    code: "INCOMPLETE",
    message: "The ordered trade differs from the reviewed basket. Prepare the quote again.",
  });
}
async function backing(
  ctx: QuoteContext,
  market: IndexMarket,
  shares: bigint,
  deposit: boolean,
): Promise<Result<Backing, BackingFailure>> {
  const { address, block } = market;
  const v = ctx.vault(address),
    at = { blockTag: block.number };
  const [amounts, cash, config] = await Promise.all([
    deposit ? v.previewDeposit(shares, at) : v.previewRedeem(shares, at),
    v.previewCash(shares, deposit, at),
    v.fees(at),
  ]);
  const rows = market.holdings.map((h, i) => ({ token: h.token, route: h.route, amount: BigInt(amounts[i]) }));
  if (rows.length !== amounts.length || (deposit && rows.some((row) => !row.amount)))
    return err({ code: "DEPOSIT_TOO_SMALL", message: "Deposit is too small for one of the basket assets." });
  return ok({ address, shares, rows, cash: BigInt(cash), config, supply: market.supply });
}

async function allocation({
  ctx,
  position,
  block,
  deposit,
  gross,
}: {
  ctx: QuoteContext;
  position: Backing;
  block: BlockRef;
  deposit: boolean;
  gross: bigint;
}): Promise<IndexFeeQuote> {
  const { address, shares, config, supply } = position,
    v = ctx.vault(address),
    at = { blockTag: block.number };
  if (ctx.client.manifest.executionVersion === 6)
    return acceptedInput(
      await previewStrategyFees({
        provider: ctx.client.provider,
        manifest: ctx.client.manifest,
        address,
        vault: v,
        blockNumber: block.number,
        gross,
        deposit,
        shares,
        finalExit: !deposit && shares === supply,
        config,
      }),
    );
  const fee = deposit ? await v.previewFee(gross, true, at) : await v.previewExitFee(gross, shares, at);
  const quoted: IndexFeeQuote = {
    gross,
    total: fee.totalFee,
    protocol: fee.protocolFee,
    creator: fee.creatorFee,
    accumulation: fee.accumulationFee,
  };
  if (!ctx.indexed) return quoted;
  // The last exit leaves no basket to add to, so its part goes to the creator.
  const accumulationBps = !deposit && shares === supply ? 0n : config.accumulationBps;
  const expected = vaultFeeQuote(gross, deposit ? config.depositRate : config.withdrawalRate, accumulationBps);
  if (hashValue(quoted) !== hashValue(expected))
    throw new Error("The vault's fee preview differs from its fee settings.");
  return quoted;
}

export async function quoteChildren({
  ctx,
  rows,
  block,
  kind,
  call,
}: {
  ctx: QuoteContext;
  rows: IndexQuote["rows"];
  block: BlockRef;
  kind: "create" | "deposit" | "redeem";
  call?: OrderedCall;
}) {
  const deposit = kind !== "redeem",
    positions: Backing[] = [],
    children: ChildSettlement[] = [];
  let proof: NestedSimulation | undefined;
  // Discover shared pools before requesting even one independent cost.
  const check = async (): Promise<Result<void, BackingFailure>> => {
    if (proof || !ctx.indexed) return ok(undefined);
    const checked = checkStrategyLiquidity(
      rows,
      positions.flatMap((p) => p.rows),
      kind,
    );
    if (checked.kind === "ok") return ok(undefined);
    const response =
      call && ctx.client.manifest.chainId === ANVIL_CHAIN_ID ? await ctx.simulate(call.action) : undefined;
    if (!response || response.kind === "error") {
      const cause = response?.error.code;
      return err({
        message: cause ? simulationReasons[cause] : checked.error.message,
        code: checked.error.code,
        simulationCode: cause,
      });
    }
    if (!call || checkEnvelope(response.value, call, ctx.client.manifest.contracts.factory).kind === "error")
      return invalidProof();
    proof = response.value;
    return ok(undefined);
  };
  const initial = await check();
  if (initial.kind === "error") return initial;
  for (const row of rows) {
    if (row.route.kind !== "index" || (!deposit && row.amount === 0n)) continue;
    const child = await ctx.client.market(row.route.address, undefined, block, false);
    const position = await backing(ctx, child, row.amount, deposit);
    if (position.kind === "error") return position;
    positions.push(position.value);
    const checked = await check();
    if (checked.kind === "error") return checked;
  }
  let childPrincipal = 0n,
    childTotal = 0n;
  if (proof && proof.children.length !== positions.length) return invalidProof();
  for (const [i, position] of positions.entries()) {
    const { address, shares, rows, cash, config } = position;
    const invocation = proof?.children[i];
    const gross = invocation
      ? BigInt(invocation.gross)
      : await independentGross({ ctx, position, block, deposit, childPrincipal: 0n });
    const fees = await allocation({ ctx, position, block, deposit, gross });
    if (!deposit && gross <= fees.total) return invalidProof();
    if (
      invocation &&
      checkInvocation({
        value: invocation,
        rows,
        cash,
        fees,
        depositRate: config.depositRate,
        settlement: ctx.client.manifest.settlementToken,
        buy: deposit,
      }).kind === "error"
    )
      return invalidProof();
    children.push({ vault: address, shares, rows, cash, fees });
    childTotal += fees.total;
    childPrincipal += deposit ? gross : gross - fees.total;
  }
  const ordered = proof && { action: proof.action, parent: proof.parent, children: proof.children };
  return ok({ childPrincipal, childTotal, children, ordered });
}

async function independentGross({
  ctx,
  position,
  block,
  deposit,
  childPrincipal,
}: {
  ctx: QuoteContext;
  position: Backing;
  block: BlockRef;
  deposit: boolean;
  childPrincipal: bigint;
}) {
  const amounts = await ctx.independent(
    position.rows.filter((row) => row.route.kind !== "index"),
    (row) =>
      deposit
        ? ctx.client.cost(row.token.address, row.route, row.amount, block)
        : ctx.client.proceeds(row.token.address, row.route, row.amount, block),
  );
  const principal = amounts.reduce((sum, amount) => sum + amount, position.cash + childPrincipal);
  return deposit ? vaultGross(principal, position.config.depositRate) : principal;
}

export async function quoteBacking({
  ctx,
  market,
  shares,
  deposit,
  call,
}: {
  ctx: QuoteContext;
  market: IndexMarket;
  shares: bigint;
  deposit: boolean;
  call?: OrderedCall;
}) {
  // Sizing retries change the shares, but use the same verified market snapshot.
  const { block } = market;
  await ctx.client.unchanged(block);
  const snapshot = await backing(ctx, market, shares, deposit);
  if (snapshot.kind === "error") return snapshot;
  const position = snapshot.value;
  const { rows, cash, config } = position;
  const quoted = await quoteChildren({
    ctx,
    rows,
    block,
    kind: deposit ? "deposit" : "redeem",
    call,
  });
  if (quoted.kind === "error") return quoted;
  const { childPrincipal, childTotal, children, ordered } = quoted.value;
  const gross = ordered
    ? BigInt(ordered.parent.gross)
    : await independentGross({ ctx, position, block, deposit, childPrincipal });
  const fees = await allocation({ ctx, position, block, deposit, gross });
  if (
    ordered &&
    checkInvocation({
      value: ordered.parent,
      rows,
      cash,
      fees,
      depositRate: config.depositRate,
      settlement: ctx.client.manifest.settlementToken,
      buy: deposit,
      children: ordered.children,
      cap: BigInt(ordered.action.limit),
    }).kind === "error"
  )
    return invalidProof();
  const settlement = ctx.indexed ? { cash, children, ordered } : undefined;
  const nested = nestedVaultFees(fees, childTotal, deposit);
  return ok({ rows, fees, settlement, nestedFees: nested.kind === "some" ? nested.value : undefined });
}
