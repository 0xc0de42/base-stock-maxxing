import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract } from "ethers";
import { decodeExecutionRoute } from "../live/executionRoutes";
import type { Address, BlockRef } from "../live/types";
import { asAddress, sameAddress, type InputFailure } from "../live/units";
import { INDEX_FACTORY_ABI } from "./abi";
import type { IndexMarket } from "./types";

import { allAccepted } from "./launchQuote";
import type { QuoteContext } from "./quoteContext";
type Holding = IndexMarket["holdings"][number];
/** Why an address is not a portfolio this deployment can show or trade. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type MarketFailure = InputFailure<"UNREGISTERED_PORTFOLIO" | "PORTFOLIO_MISMATCH" | "NESTED_TOO_DEEP">;
export async function readMarket({
  ctx,
  address,
  account,
  supplied,
  allowChildren,
}: {
  ctx: QuoteContext;
  address: Address;
  account: Address | undefined;
  supplied: BlockRef | undefined;
  allowChildren: boolean;
}): Promise<Result<IndexMarket, MarketFailure>> {
  const block = supplied ?? (await ctx.client.block());
  await ctx.client.validate(block);
  const at = { blockTag: block.number },
    f = new Contract(ctx.client.manifest.contracts.factory, INDEX_FACTORY_ABI, ctx.client.provider);
  if (!(await f.isVault(address, at)))
    return err({ code: "UNREGISTERED_PORTFOLIO", message: "Unregistered portfolio." });
  const v = ctx.vault(address);
  const [name, symbol, metadataURI, creator, supply, userShares, assets, closed, factory, executor, settlement] =
    await Promise.all([
      v.name(at),
      v.symbol(at),
      v.metadataURI(at),
      v.creator(at),
      v.totalSupply(at),
      account ? v.balanceOf(account, at) : 0n,
      v.constituents(at),
      v.closed(at),
      v.factory(at),
      v.executor(at),
      v.settlementToken(at),
    ]);
  if (
    !sameAddress(factory, ctx.client.manifest.contracts.factory) ||
    !sameAddress(executor, ctx.client.manifest.contracts.executor) ||
    !sameAddress(settlement, ctx.client.manifest.settlementToken)
  )
    return err({ code: "PORTFOLIO_MISMATCH", message: "Portfolio wiring mismatch." });
  const rawAssets: unknown = assets;
  // defect: the vault's ABI declares `constituents` as address[], which ethers decodes to an array or rejects
  if (!Array.isArray(rawAssets)) throw new Error("Invalid constituent list.");
  const readings = await ctx.independent<unknown, Result<Holding, MarketFailure>>(rawAssets, async (raw) => {
    // defect: ethers decodes each item of an address[] to a string
    if (typeof raw !== "string") throw new Error("Invalid constituent address.");
    const asset = asAddress(raw);
    const [token, route, rawAmount] = await Promise.all([
      ctx.client.token(asset, block),
      ctx.feeEnabled ? ctx.feeRoute(asset, block) : v.executionRoute(asset, at).then(decodeExecutionRoute),
      v.collateralBalance(asset, at),
    ]);
    const amount: unknown = rawAmount;
    // defect: the ABI declares `collateralBalance` as uint256, which ethers decodes to a bigint that is never negative
    if (typeof amount !== "bigint" || amount < 0n) throw new Error("Invalid collateral balance.");
    if (!allowChildren && route.kind === "index")
      return err({ code: "NESTED_TOO_DEEP", message: "Invalid nested vault depth." });
    // expected: a price that can't be read leaves this value and the portfolio's backing unknown, never zero.
    const ratio = await ctx.client.ratio(asset, route, block).catch(() => undefined);
    const valueUsdc = ratio ? (amount * ratio.denominator) / ratio.numerator : undefined;
    return ok({ token, amount, route, valueUsdc });
  });
  const accepted = allAccepted(readings);
  if (accepted.kind === "error") return accepted;
  const holdings = accepted.value;
  const cashUsdc: bigint | undefined = ctx.feeEnabled ? await v.cashBalance(at) : undefined;
  const backingUsdc = holdings.every((h) => h.valueUsdc !== undefined)
    ? holdings.reduce((n, h) => n + (h.valueUsdc ?? 0n), cashUsdc ?? 0n)
    : undefined;
  await ctx.client.unchanged(block);
  return ok({
    address,
    name,
    symbol,
    metadataURI,
    creator: asAddress(creator),
    supply,
    userShares,
    holdings,
    backingUsdc,
    cashUsdc,
    closed,
    block,
  });
}
