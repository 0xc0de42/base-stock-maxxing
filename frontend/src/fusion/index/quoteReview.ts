import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, Interface, formatUnits, type Provider, type Signer } from "ethers";
import { decodeExecutionRoute } from "../live/executionRoutes";
import { journalScope, type ScopeFailure } from "../live/journal";
import { strategyReview } from "../live/strategyReview";
import type { BlockRef } from "../live/types";
import { errorMessage, hashValue, sameAddress, type InputFailure } from "../live/units";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI } from "./abi";
import { previewBasket } from "./basketPreview";
import { strategyFeeQuote } from "./feePolicy";
import type { IndexQuote } from "./types";
import { VAULT_FIRST_PURCHASE_RAW } from "./vaultFees";

import { quoteBacking, quoteChildren, type BackingFailure } from "./basketBacking";
import type { QuoteContext } from "./quoteContext";
import { quoteFingerprint, strategyFactoryInterface, vaultInterface } from "./quoteTerms";
/** Why a quote no longer belongs to this wallet, deployment or chain. The message is the text the visitor sees.
 * A failed read of the app's own chain is not one of these: it still rejects with its own error. */
export type QuoteFailure =
  | ScopeFailure
  | InputFailure<"QUOTE_CHANGED" | "WALLET_CHANGED" | "DEPLOYMENT_CHANGED" | "QUOTE_EXPIRED" | "CHAIN_ADVANCED">
  | WalletForkFailure;
interface WalletForkFailure extends InputFailure<"WALLET_FORK"> {
  fork: WalletForkError;
  /** What the wallet threw when it could not be reached. */
  cause?: unknown;
}
/** Why a reviewed quote must not be approved or signed. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
interface ReviewFailure extends InputFailure<
  | "DEPLOYMENT_MISMATCH"
  | "REVIEW_INCOMPLETE"
  | "UNREADABLE_CALL"
  | "CALL_MISMATCH"
  | "INSUFFICIENT_USDC"
  | "SIMULATION_FAILED"
  | "CHANGED_TERMS"
  | "AMOUNTS_CHANGED"
  | "QUOTE_CHANGED"
  | "VAULT_CHANGED"
  | "APPROVAL_REFUSED"
  | "APPROVAL_UNCONFIRMED"
  | "BEHIND_APPROVAL"
  | "ALLOWANCE_TOO_LOW"
  | "LOCAL_QUOTE_REQUIRED"
  | "FORK_CHANGED"
> {
  /** What ethers threw, for `UNREADABLE_CALL`. */
  cause?: unknown;
}
type Reviewed<T = void> = Result<T, ReviewFailure | BackingFailure>;
/** The outcome of a step between the review and the wallet's prompt. */
export type Submittable<T = void> = Result<T, QuoteFailure | ReviewFailure | BackingFailure>;
export interface ReadyCall {
  block: BlockRef;
  gasLimit: bigint;
  /** The last check before the wallet is asked to sign. Nothing may be signed after a refusal. */
  beforeSign(): Promise<Submittable>;
}
export function refuseReview(code: ReviewFailure["code"], message: string): Reviewed<never> {
  return err({ code, message });
}
export function refuseAllowance(): Reviewed<never> {
  return refuseReview("ALLOWANCE_TOO_LOW", "Approval did not establish the reviewed allowance.");
}
function decodeCall(
  abi: Interface,
  method: string,
  data: string,
): Reviewed<ReturnType<Interface["decodeFunctionData"]>> {
  try {
    return ok(abi.decodeFunctionData(method, data));
  } catch (cause) {
    return err({ code: "UNREADABLE_CALL", message: errorMessage(cause), cause });
  }
}
export class WalletForkError extends Error {
  constructor(
    readonly forkReason: "behind" | "mismatch" | "rpc",
    readonly blockNumber: number,
    readonly appHash: string,
    readonly walletHash?: string,
  ) {
    super(
      forkReason === "mismatch"
        ? "Wallet and app are connected to different forks. Update your wallet RPC to the app's configured network, then refresh the quote."
        : forkReason === "behind"
          ? "Wallet RPC is behind or cannot find the app's block. Check the wallet RPC, then retry."
          : "Wallet RPC could not be reached. Check your wallet connection, then retry.",
    );
    this.name = "WalletForkError";
  }
}
function refuseFork(fork: WalletForkError, cause?: unknown): Result<never, WalletForkFailure> {
  return err({ code: "WALLET_FORK", message: fork.message, fork, ...(cause !== undefined && { cause }) });
}
/** Hold the target height fixed while a lagging wallet catches up. Never retry a
 * confirmed hash mismatch, or accept a common ancestor instead of this head. */
async function checkWalletBlock(wallet: Provider, expected: BlockRef): Promise<Result<void, WalletForkFailure>> {
  for (let attempt = 0; ; attempt++) {
    let walletBlock;
    try {
      walletBlock = await wallet.getBlock(expected.number);
    } catch (cause) {
      return refuseFork(new WalletForkError("rpc", expected.number, expected.hash), cause);
    }
    if (walletBlock?.hash)
      return walletBlock.hash === expected.hash
        ? ok(undefined)
        : refuseFork(new WalletForkError("mismatch", expected.number, expected.hash, walletBlock.hash));
    if (attempt === 2) return refuseFork(new WalletForkError("behind", expected.number, expected.hash));
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
/** The current block, once the quote is still unedited, in time and on the wallet's own chain. */
export async function checkQuote(
  ctx: QuoteContext,
  q: IndexQuote,
  signer: Signer,
  mode: "sign" | "recover" = "sign",
): Promise<Result<BlockRef, QuoteFailure>> {
  if (
    quoteFingerprint(q) !== q.fingerprint ||
    (q.binding.manifestHash !== undefined && q.binding.manifestHash !== hashValue(ctx.client.manifest)) ||
    q.binding.chainId !== ctx.client.manifest.chainId ||
    !sameAddress(q.binding.factory, ctx.client.manifest.contracts.factory)
  )
    return err({ code: "QUOTE_CHANGED", message: "Quote changed. Prepare it again." });
  if (
    !sameAddress(await signer.getAddress(), q.binding.account) ||
    !signer.provider ||
    (await signer.provider.getNetwork()).chainId !== BigInt(q.binding.chainId)
  )
    return err({ code: "WALLET_CHANGED", message: "Wallet changed. Prepare the quote again." });
  if (ctx.client.manifest.executionVersion === 6) {
    const scope = q.binding.manifestHash ? await journalScope(ctx.client, q.binding.account) : undefined;
    if (scope?.kind === "error") return scope;
    if (!scope || scope.value !== q.binding.scope)
      return err({ code: "DEPLOYMENT_CHANGED", message: "Strategy deployment changed. Prepare the quote again." });
  }
  const expired = (at: BlockRef) =>
    mode === "sign" && (BigInt(at.timestamp) > q.binding.deadline || at.number - q.binding.block.number > 20);
  const refuseExpired = () => err({ code: "QUOTE_EXPIRED", message: "Quote expired. Prepare it again." } as const);
  const block = await ctx.client.block();
  if (expired(block)) return refuseExpired();
  await ctx.client.unchanged(q.binding.block);
  for (const expected of [q.binding.block, block]) {
    const shared = await checkWalletBlock(signer.provider, expected);
    if (shared.kind === "error") return shared;
  }
  // Catch a reset/reorg or quote expiry while waiting for the wallet.
  await ctx.client.unchanged(q.binding.block);
  await ctx.client.unchanged(block);
  const latest = await ctx.client.block();
  if (expired(latest)) return refuseExpired();
  if (ctx.client.manifest.executionVersion === 6 && mode === "sign") {
    const pending = await ctx.client.provider.getBlock("pending");
    if (latest.hash !== block.hash || !pending || BigInt(pending.timestamp) >= q.binding.deadline)
      return err({ code: "CHAIN_ADVANCED", message: "The chain advanced or this review expired. Review again." });
  }
  await ctx.client.validate(latest);
  return ok(block);
}

/** Whether the allowance already covers the reviewed maximum. */
export async function checkFunding(
  ctx: QuoteContext,
  q: IndexQuote,
  signer: Signer,
  block: BlockRef,
): Promise<Reviewed<boolean>> {
  if (!q.spender) return ok(true);
  const token = new Contract(ctx.client.manifest.settlementToken, INDEX_ERC20_ABI, signer);
  const at = { blockTag: block.number };
  const [balance, allowance]: [bigint, bigint] = await Promise.all([
    token.balanceOf(q.binding.account, at),
    token.allowance(q.binding.account, q.spender, at),
  ]);
  await ctx.client.unchanged(block);
  if (balance < q.maxUsdc)
    return refuseReview(
      "INSUFFICIENT_USDC",
      `Insufficient USDC for the reviewed maximum. Account ${q.binding.account} has ${formatUnits(balance, 6)} USDC at block ${block.number}; ${formatUnits(q.maxUsdc, 6)} USDC required. Refresh the quote after funding.`,
    );
  return ok(allowance >= q.maxUsdc);
}

/** Approval can advance the fork. Replay the reviewed calldata without resizing it. */
export async function checkEconomics(ctx: QuoteContext, q: IndexQuote, block: BlockRef): Promise<Reviewed> {
  const original = q.settlement?.ordered?.action;
  const call = original && { action: { ...original, blockHash: block.hash }, data: q.data };
  const compare = (next: IndexQuote["settlement"]): Reviewed => {
    // Approval can change allowance, gas and the head hash, never any settlement amount.
    const expected =
      call && q.settlement?.ordered
        ? { ...q.settlement, ordered: { ...q.settlement.ordered, action: call.action } }
        : q.settlement;
    return hashValue(next ?? null) === hashValue(expected ?? null)
      ? ok(undefined)
      : refuseReview("CHANGED_TERMS", "Vault amounts or fees changed. Prepare the quote again.");
  };
  if (q.kind !== "create") {
    if (ctx.client.manifest.executionVersion !== 6) return ok(undefined);
    const market = await ctx.client.market(q.to, undefined, block);
    const quoted = await quoteBacking({
      ctx,
      market,
      shares: q.shares,
      deposit: q.kind === "deposit",
      call,
    });
    if (quoted.kind === "error") return quoted;
    const { rows, fees, nestedFees, settlement } = quoted.value;
    const settled = compare(settlement);
    if (settled.kind === "error") return settled;
    if (
      hashValue([rows, fees, nestedFees]) !== hashValue([q.rows, q.fees, q.nestedFees]) ||
      q.estimatedUsdc !== (q.kind === "deposit" ? fees.gross : fees.gross - fees.total)
    )
      return refuseReview("AMOUNTS_CHANGED", "Vault amounts or fees changed. Prepare the quote again.");
    await ctx.client.unchanged(block);
    return ok(undefined);
  }
  if (
    ctx.client.manifest.executionVersion === 2 ||
    ctx.client.manifest.routePolicyVersion !== 1 ||
    (ctx.client.manifest.executionVersion === 5 && block.hash === q.binding.block.hash)
  )
    return ok(undefined);
  const decoded = decodeCall(ctx.creationInterface, "createPortfolio", q.data);
  if (decoded.kind === "error") return decoded;
  const [config] = decoded.value;
  const result = await previewBasket(ctx.client.provider, {
    address: ctx.client.manifest.preview,
    factory: q.to,
    creation: q.data,
    blockNumber: block.number,
    budget: q.maxUsdc,
    rate: config.fees.depositRate,
    slippageBps: VAULT_FIRST_PURCHASE_RAW.slippageBps,
  });
  if (result.kind === "error") return refuseReview("SIMULATION_FAILED", result.error.message);
  const quoted = await quoteChildren({ ctx, rows: q.rows, block, kind: "create", call });
  if (quoted.kind === "error") return quoted;
  const { childTotal, children, ordered } = quoted.value;
  if (ctx.client.manifest.executionVersion === 6) {
    const settled = compare({ cash: 0n, children, ordered });
    if (settled.kind === "error") return settled;
  }
  if (
    result.value.principal !== q.estimatedUsdc ||
    result.value.spent !== q.fees?.gross ||
    childTotal !== (q.nestedFees?.childTotal ?? 0n)
  )
    return refuseReview("QUOTE_CHANGED", "Quote changed. Prepare it again.");
  if (ctx.client.manifest.executionVersion === 6) {
    const predicted = await new Contract(q.to, STRATEGY_FACTORY_ABI, ctx.client.provider).predictVault(
      q.binding.account,
      config.salt,
      { blockTag: block.number },
    );
    if (!q.predictedVault || !sameAddress(predicted, q.predictedVault))
      return refuseReview("VAULT_CHANGED", "The predicted vault changed. Prepare the quote again.");
    await ctx.client.unchanged(block);
  }
  return ok(undefined);
}
export function verifyCall(ctx: QuoteContext, q: IndexQuote): Reviewed {
  const deadline = q.binding.deadline;
  const strategy = ctx.client.manifest.executionVersion === 6;
  if (strategy !== !!q.fees?.strategy || (strategy && q.kind === "redeemInKind"))
    return refuseReview("DEPLOYMENT_MISMATCH", "Fee review does not match the selected deployment.");
  if (q.kind === "create") {
    const decoded = decodeCall(ctx.creationInterface, "createPortfolio", q.data);
    if (decoded.kind === "error") return decoded;
    const [config] = decoded.value;
    if (strategy) {
      const accepted = strategyReview(q);
      if (accepted.kind === "error") return accepted;
      const review = accepted.value;
      if (
        !q.intentId ||
        config.fees.accumulationBps !== BigInt(review.weights[0]) ||
        strategyFactoryInterface.encodeFunctionData("createPortfolio", [config, review.weights]) !== q.data ||
        review.feesHash !== hashValue(strategyFeeQuote(review.gross, config.fees.depositRate, review.weights)) ||
        q.shares !== q.estimatedUsdc * 10n ** 12n ||
        config.amounts.length !== q.rows.length
      )
        return refuseReview("CALL_MISMATCH", "Strategy configuration differs from the reviewed creation.");
    }
    if (
      !q.predictedVault ||
      !q.spender ||
      !sameAddress(q.to, ctx.client.manifest.contracts.factory) ||
      (q.intentId !== undefined && (!q.binding.scope || config.salt !== q.intentId)) ||
      (ctx.feeEnabled && q.maxUsdc !== VAULT_FIRST_PURCHASE_RAW.budget) ||
      !sameAddress(q.spender, q.to) ||
      config.maxQuote !== q.maxUsdc ||
      config.deadline !== deadline ||
      q.rows.length !== config.assets.length ||
      q.rows.some(
        (row, i) =>
          !sameAddress(row.token.address, config.assets[i]) ||
          row.amount !== config.amounts[i] ||
          (!ctx.feeEnabled && hashValue(row.route) !== hashValue(decodeExecutionRoute(config.routes[i]))),
      )
    )
      return refuseReview("CALL_MISMATCH", "Index creation calldata differs from the reviewed basket.");
    return ok(undefined);
  }
  const method = q.kind === "deposit" ? "depositQuote" : q.kind === "redeem" ? "redeemQuote" : "redeemInKind";
  const decoded = decodeCall(vaultInterface, method, q.data);
  if (decoded.kind === "error") return decoded;
  const args = decoded.value;
  if (
    (strategy && vaultInterface.encodeFunctionData(method, args) !== q.data) ||
    q.shares <= 0n ||
    args[0] !== q.shares ||
    args.at(-1) !== deadline ||
    (q.kind === "deposit" ? !q.spender || !sameAddress(q.spender, q.to) || args[1] !== q.maxUsdc : !!q.spender) ||
    (q.kind === "redeem" && args[1] <= 0n)
  )
    return refuseReview("CALL_MISMATCH", "Index call differs from the reviewed limits.");
  return ok(undefined);
}
