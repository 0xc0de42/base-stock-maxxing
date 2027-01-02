import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, hexlify, randomBytes } from "ethers";
import { ANVIL_CHAIN_ID } from "../../config/constants";
import { discoverV3BasketRoutes, quoteV3BasketCandidates } from "../live/basketRoutes";
import { encodeExecutionRoute } from "../live/executionRoutes";
import { journalScope, type ScopeFailure } from "../live/journal";
import type { Address, BlockRef, ExecutionRoute } from "../live/types";
import { asAddress, hashValue, sameAddress, type InputFailure } from "../live/units";
import { INDEX_FACTORY_ABI } from "./abi";
import { previewBasket, type PreviewFailure } from "./basketPreview";
import { checkBasketWeights, type BasketLeg, type SizingFailure } from "./basketSizing";
import { nestedVaultFees, vaultGross, vaultPrincipal } from "./feePolicy";
import { checkInvocation, type OrderedCall } from "./orderedQuote";
import type { ChildSettlement, IndexCreateInput, IndexQuote, IndexRoute, VaultSettlement } from "./types";

import type { AssetFailure } from "./assetPricing";
import { invalidProof, quoteChildren, type BackingFailure } from "./basketBacking";
import type { ClankerPaths } from "./clankerPaths";
import type { QuoteContext } from "./quoteContext";
import type { LaunchFailure } from "./quoteTerms";
import { BPS, checkLaunchTerms, launchFees } from "./quoteTerms";
function typedRoute(route: IndexRoute): Result<ExecutionRoute, InputFailure<"UNSUPPORTED_ROUTE">> {
  if (route.kind !== "v3" && route.kind !== "v4")
    return err({ code: "UNSUPPORTED_ROUTE", message: "Route is not supported by the legacy index executor." });
  return ok(route);
}
/** Why a basket can't be launched as asked. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
type LaunchQuoteFailure =
  | BackingFailure
  | InputFailure<"UNSUPPORTED_ROUTE">
  | LaunchFailure
  | ScopeFailure
  | AssetFailure
  | SizingFailure
  | PreviewFailure
  | InputFailure<"OVER_BUDGET">;
/** What the basket of a launch costs before the vault's own fee, and the terms of the vaults it buys. */
interface BasketCost {
  principal: bigint;
  childTotal: bigint;
  children: ChildSettlement[];
  /** The settlement a simulation proved, when the basket's trades share liquidity. */
  ordered: VaultSettlement["ordered"];
}
export function allAccepted<T, E>(results: ReadonlyArray<Result<T, E>>): Result<T[], E> {
  const values: T[] = [];
  for (const result of results) {
    if (result.kind === "error") return result;
    values.push(result.value);
  }
  return ok(values);
}

export async function quoteLaunch(
  ctx: QuoteContext,
  account: Address,
  input: IndexCreateInput,
  clankerPaths?: ClankerPaths,
): Promise<Result<IndexQuote, LaunchQuoteFailure>> {
  const { indexed } = ctx;
  if (indexed) input = structuredClone(input);
  const launch = checkLaunchTerms(ctx.client.manifest, input);
  if (launch.kind === "error") return launch;
  const { metadataURI, picks, budget, slip, policy } = launch.value;
  const block = await ctx.client.block();
  await ctx.client.validate(block);
  // A reload may change prices and the deadline. Keep the factory salt stable
  // only for the same draft, creator, deployment and requested launch terms.
  const scoped = input.draftId || indexed ? await journalScope(ctx.client, account) : ok(undefined);
  if (scoped.kind === "error") return scoped;
  const scope = scoped.value;
  const manifestHash = hashValue(ctx.client.manifest);
  const intentId =
    scope &&
    hashValue([
      scope,
      input.draftId || hexlify(randomBytes(32)),
      input.name.trim(),
      input.symbol.trim(),
      input.description.trim(),
      metadataURI,
      picks,
      budget,
      slip,
      policy,
      ...(indexed ? [manifestHash] : []),
    ]);
  const available = policy ? vaultPrincipal(budget, policy.depositRate) : budget;
  // Independent quotes omit shared pool movement. Leave one basis point before checking the exact debit.
  const principalCap = indexed && picks.length > 1 ? (available * (BPS - 1n)) / BPS : available;
  const priced = allAccepted(
    await ctx.independent(picks, async (pick): Promise<Result<BasketLeg, LaunchQuoteFailure>> => {
      const path = indexed && clankerPaths?.get(pick.address.toLowerCase());
      if (
        path &&
        (path.block.number !== String(block.number) || path.block.hash.toLowerCase() !== block.hash.toLowerCase())
      )
        return err({ code: "NO_ROUTE", message: "The chain advanced during route review. Retry for a current quote." });
      const saved = path?.route;
      const token = await ctx.client.token(pick.address, block, path?.metadata);
      const { route, ratio } = saved
        ? { route: saved, ratio: await ctx.client.ratio(pick.address, saved, block) }
        : await ctx.client.route(pick.address, block);
      if (!ratio || ratio.numerator <= 0n || ratio.denominator <= 0n)
        return err({ code: "NO_PRICE", message: `No active price for ${pick.address}.` });
      const allocated = (((principalCap * pick.weight) / BPS) * BPS) / (BPS + slip);
      const amount = (allocated * ratio.numerator) / ratio.denominator;
      return ok({ row: { token, route, amount }, weight: pick.weight, ratio });
    }),
  );
  if (priced.kind === "error") return priced;
  const legs = priced.value;
  const rows = legs.map((leg) => leg.row);
  const deadline = await ctx.quoteDeadline(block),
    salt = intentId ?? hexlify(randomBytes(32));
  const principalLimit = (principalCap * BPS) / (BPS + slip);
  // Nested vaults round each child's underlying token amounts up. Resizing
  // exactly to the cap can keep producing the same debit one raw unit over.
  const funded = ctx.creationPricing === "funded" && indexed && ctx.client.manifest.chainId === ANVIL_CHAIN_ID;
  const resizeTarget = funded ? (principalLimit * (BPS - 1n)) / BPS : principalLimit;
  const spendLimit = (budget * BPS) / (BPS + slip);
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (indexed) {
      const weights = checkBasketWeights(legs);
      if (weights.kind === "error") return weights;
    }
    const config = {
      name: input.name.trim(),
      symbol: input.symbol.trim(),
      metadataURI,
      salt,
      assets: rows.map((r) => r.token.address),
      amounts: rows.map((r) => r.amount),
      maxQuote: budget,
      deadline,
    };
    const call: OrderedCall | undefined =
      indexed && policy
        ? {
            data: ctx.creationInterface.encodeFunctionData("createPortfolio", [{ ...config, fees: policy }]),
            action: {
              kind: "create",
              sender: account,
              blockHash: block.hash,
              deadline: String(deadline),
              limit: String(budget),
              name: config.name,
              symbol: config.symbol,
              metadataURI,
              salt,
              assets: config.assets,
              amounts: config.amounts.map(String),
              fees: {
                depositRate: Number(policy.depositRate),
                withdrawalRate: Number(policy.withdrawalRate),
                accumulationBps: Number(policy.accumulationBps),
              },
            },
          }
        : undefined;
    const candidate = await quoteCreationRows(ctx, rows, block, call);
    if (
      candidate.kind === "error" &&
      "simulationCode" in candidate.error &&
      candidate.error.simulationCode === "REVERTED"
    ) {
      await ctx.client.unchanged(block);
      for (const row of rows) row.amount = (row.amount * 95n) / 100n;
      continue;
    }
    if (candidate.kind === "error") return candidate;
    const { principal, childTotal, ordered, children } = candidate.value;
    if (principal > principalLimit) {
      await ctx.client.unchanged(block);
      if (attempt === maxAttempts) break;
      for (const row of rows) row.amount = (row.amount * resizeTarget) / principal;
      continue;
    }

    // Legacy route discovery may update the selected V3 path during sizing.
    const routes = allAccepted(!policy && !call ? rows.map((r) => typedRoute(r.route)) : []);
    if (routes.kind === "error") return routes;
    const data =
      call?.data ??
      ctx.creationInterface.encodeFunctionData("createPortfolio", [
        {
          ...config,
          ...(policy ? { fees: policy } : { routes: routes.value.map((r) => encodeExecutionRoute(r)) }),
        },
      ]);
    let estimated = principal;
    let gross = policy ? vaultGross(principal, policy.depositRate) : principal;
    // A funded seed uses exact-output prices (or the ordered settlement proof)
    // and executes the real deposit. Wallet launches still prove the round trip.
    if (funded && gross > spendLimit) {
      await ctx.client.unchanged(block);
      for (const row of rows) row.amount = (row.amount * resizeTarget) / principal;
      continue;
    }
    if (policy && indexed && !funded) {
      const result = await previewBasket(ctx.client.provider, {
        address: indexed.preview,
        factory: ctx.client.manifest.contracts.factory,
        creation: data,
        blockNumber: block.number,
        budget,
        rate: policy.depositRate,
        slippageBps: slip,
      });
      if (result.kind === "error") {
        const failure = result.error;
        if (failure.code !== "SLIPPAGE" || attempt === maxAttempts) return result;
        await ctx.client.unchanged(block);
        for (const row of rows) row.amount = (row.amount * spendLimit) / failure.spent;
        continue;
      }
      estimated = result.value.principal;
      gross = result.value.spent;
    }
    const fees = policy && launchFees(gross, policy);
    const predictedVault = asAddress(
      await new Contract(ctx.client.manifest.contracts.factory, INDEX_FACTORY_ABI, ctx.client.provider).predictVault(
        account,
        salt,
        { blockTag: block.number },
      ),
    );
    if (
      ordered &&
      (!fees ||
        !policy ||
        !sameAddress(ordered.parent.vault, predictedVault) ||
        checkInvocation({
          value: ordered.parent,
          rows,
          cash: 0n,
          fees,
          depositRate: policy.depositRate,
          settlement: ctx.client.manifest.settlementToken,
          buy: true,
          children: ordered.children,
          cap: budget,
        }).kind === "error")
    )
      return invalidProof();
    await ctx.client.unchanged(block);
    const nested = fees ? nestedVaultFees(fees, childTotal, true) : undefined;
    const quote = ctx.quote({
      kind: "create",
      ...(indexed && { settlement: { cash: 0n, children, ordered }, slippageBps: slip }),
      intentId,
      binding: {
        account,
        manifestHash,
        scope,
        chainId: ctx.client.manifest.chainId,
        factory: ctx.client.manifest.contracts.factory,
        block,
        deadline,
      },
      to: ctx.client.manifest.contracts.factory,
      data,
      spender: ctx.client.manifest.contracts.factory,
      maxUsdc: budget,
      estimatedUsdc: estimated,
      shares: estimated * 10n ** 12n,
      rows,
      predictedVault,
      ...(fees && { fees, nestedFees: nested?.kind === "some" ? nested.value : undefined }),
    });
    return ok(quote);
  }
  return err({
    code: "OVER_BUDGET",
    message: "Could not fit this basket inside the USDC budget. Reduce the amount or change the basket.",
  });
}

async function quoteCreationRows(
  ctx: QuoteContext,
  rows: IndexQuote["rows"],
  block: BlockRef,
  call?: OrderedCall,
): Promise<Result<BasketCost, AssetFailure | BackingFailure>> {
  const quoted = await quoteChildren({
    ctx,
    rows,
    block,
    kind: "create",
    call,
  });
  if (quoted.kind === "error") return quoted;
  const { childPrincipal, childTotal, ordered, children } = quoted.value;
  if (ordered) return ok({ principal: BigInt(ordered.parent.net), childTotal, ordered, children });
  const amounts = allAccepted(
    await ctx.independent(rows, async (r): Promise<Result<bigint, AssetFailure>> => {
      if (r.route.kind === "index") return ok(0n);
      // A fee vault commits its exact path at deployment. Only v2 accepts a new path in calldata.
      if (r.route.kind === "v3" && !ctx.feeEnabled) {
        const discovery = await discoverV3BasketRoutes(ctx.client.provider, r.token.address, block);
        if (discovery.kind === "error") return discovery;
        const result = await quoteV3BasketCandidates(ctx.client.provider, discovery.value, r.amount, block);
        if (result.kind === "error") return result;
        if (result.value.status !== "available")
          return err({ code: "NO_QUOTE", message: `No executable USDC quote for ${r.token.symbol} at this amount.` });
        r.route = result.value.route;
        return ok(result.value.amountIn);
      }
      return ok(await ctx.client.cost(r.token.address, r.route, r.amount, block));
    }),
  );
  if (amounts.kind === "error") return amounts;
  const principal = amounts.value.reduce((sum, amount) => sum + amount, childPrincipal);
  return ok({ principal, childTotal, ordered, children });
}
