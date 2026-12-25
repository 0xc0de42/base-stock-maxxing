import { quoteV4BasketExactOutput } from "./v4BasketQuote";
import { discoverV3BasketRoutes, quoteV3BasketCandidates } from "./basketRoutes";
import { checkLaunchReceipt } from "./launchReceipt";
import { Contract } from "ethers";
import type { CreateForm } from "../core";
import { EXECUTOR_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import { assessConstituent } from "./venues/constituent";
import { requireExecution } from "./deployment";
import { asAddress, parseTokenAmount, requireRaw, sameAddress } from "./units";
import { readV4SpotStates, registeredLaunchSpot, spotRatioForRoute, type SpotRatio } from "./valuation";
import type {
  Address,
  BlockRef,
  ExecutionResult,
  ExecutionRoute,
  LaunchDraft,
  PoolKey,
  PreparedAction,
  Progress,
  TokenMeta,
} from "./types";

export const originalV5FixedFields = {
  taxDays: "0",
  antiFarmerMinutes: "0",
  lp: "0",
  poolUsd: "0",
  poolShares: "0",
  dividendToken: "usd",
} as const;

export interface LaunchFunding {
  mode: LaunchDraft["mode"];
  metadataURI: string;
  reserveBudget: string;
  minimumCreatorShares: string;
  antiSnipeEnabled: boolean;
}
interface PricedAsset {
  token: TokenMeta;
  // Spot ratios express raw output units per raw settlement unit.
  ratio: SpotRatio;
  executionRoute: PoolKey[] | null;
  typedRoute?: ExecutionRoute;
}
const BPS = 10000n;
const WAD = 10n ** 18n;
const percent = (text: string) => parseTokenAmount(text, 2);

/** Desired creator allocation and the slippage-derived minimum the native launch buy must deliver. */
export function creatorTargets(form: CreateForm, cap: bigint) {
  const seedShares = requireRaw(parseTokenAmount(form.seed, 18), "Initial outstanding shares");
  if (seedShares > cap) throw new Error("Initial outstanding shares exceed the fixed supply.");
  let creatorShares: bigint;
  try {
    creatorShares = parseTokenAmount(form.creatorShares ?? "", 18);
  } catch {
    creatorShares = 0n;
  }
  if (creatorShares <= 0n || creatorShares >= seedShares)
    throw new Error("Set a creator allocation above zero and below the initial outstanding shares.");
  const slippage = percent(form.slippage);
  if (slippage >= BPS) throw new Error("Slippage must be below 100%.");
  const minCreatorShares = (creatorShares * (BPS - slippage)) / BPS;
  if (minCreatorShares <= 0n) throw new Error("The creator allocation is too small for the selected slippage.");
  const reserveShares = cap - seedShares;
  return { seedShares, creatorShares, minCreatorShares, reserveShares, purchaseTarget: reserveShares + creatorShares };
}

export function buildOriginalLaunch(
  form: CreateForm,
  funding: LaunchFunding,
  quote: TokenMeta,
  cap: bigint,
  priced: PricedAsset[],
) {
  if (!form.name.trim() || !form.symbol.trim() || Array.from(form.symbol.trim()).length > 10)
    throw new Error("Enter a name and a symbol of up to ten characters.");
  if (!/^(ipfs|https):\/\/[^\s]+$/i.test(funding.metadataURI.trim()) || funding.metadataURI.length > 2048)
    throw new Error("Supply the finalized metadata JSON URI (IPFS or HTTPS).");
  if (Object.entries(originalV5FixedFields).some(([key, value]) => form[key as keyof CreateForm] !== value))
    throw new Error(
      "Native launches use permanent fees and native liquidity allocation. Reset the unsupported fields.",
    );
  if (funding.mode !== "inKind" && funding.mode !== "withQuote") throw new Error("Choose how to fund the basket.");
  const seedShares = requireRaw(parseTokenAmount(form.seed, 18), "Initial outstanding shares");
  const minCreatorShares = requireRaw(parseTokenAmount(funding.minimumCreatorShares, 18), "Minimum creator shares");
  if (seedShares > cap || minCreatorShares >= seedShares)
    throw new Error("Check the initial supply and minimum creator allocation.");
  // Allow a per-share NAV smaller than one raw settlement unit.
  const backingBudget = requireRaw(
    (parseTokenAmount(form.nav, 18) * seedShares * 10n ** BigInt(quote.decimals)) / (WAD * WAD),
    "Basket backing budget",
  );
  const quoteBudget = requireRaw(
    parseTokenAmount(funding.reserveBudget.trim(), quote.decimals),
    "Native purchase budget",
  );
  if (form.picks.length < 1 || form.picks.length > 10) throw new Error("Choose one to ten basket assets.");
  const weights = form.picks.map((p) => requireRaw(percent(p.weight), "Target weight"));
  if (weights.reduce((a, b) => a + b, 0n) !== BPS) throw new Error("Initial basket weights must total 100%.");
  const addresses = form.picks.map((p) => asAddress(p.asset));
  if (new Set(addresses).size !== addresses.length) throw new Error("Each basket asset must be unique.");
  const rows = addresses
    .map((address, i) => {
      const entry = priced.find((a) => sameAddress(a.token.address, address));
      if (!entry || entry.ratio.numerator <= 0n || entry.ratio.denominator <= 0n)
        throw new Error(`Missing verified spot price for ${address}.`);
      if (
        funding.mode === "withQuote" &&
        !sameAddress(address, quote.address) &&
        !entry.executionRoute?.length &&
        !entry.typedRoute
      )
        throw new Error(`Settlement funding has no validated route for ${address}.`);
      const amount = requireRaw(
        (backingBudget * weights[i] * entry.ratio.numerator) / (BPS * entry.ratio.denominator),
        `Backing for ${address}`,
      );
      return { ...entry, address, amount, weightBps: weights[i] };
    })
    .sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  const holders = percent(form.dividends),
    accumulation = percent(form.acc),
    retirement = percent(form.ret);
  const vaultShare = BPS - holders;
  if (vaultShare <= 0n || accumulation + retirement > vaultShare)
    throw new Error("Fee allocations must leave room for the selected vault strategies.");
  const minStrategyQuote =
    accumulation + retirement > 0n
      ? requireRaw(parseTokenAmount(form.minStrategy, quote.decimals), "Minimum strategy balance")
      : 0n;
  const minimumHolding = holders > 0n ? (cap * parseTokenAmount(form.minHold, 4)) / 1000000n : 0n;
  if (minimumHolding > cap) throw new Error("Minimum dividend holding exceeds the fixed supply.");
  const slippage = funding.mode === "withQuote" ? percent(form.slippage) : 0n;
  if (slippage > BPS) throw new Error("Slippage cannot exceed 100%.");
  const basketCap = (backingBudget * (BPS + slippage) + BPS - 1n) / BPS;
  const draft: LaunchDraft = {
    name: form.name.trim(),
    symbol: form.symbol.trim().toUpperCase(),
    metadataURI: funding.metadataURI.trim(),
    seedShares,
    minCreatorShares,
    quoteBudget,
    mode: funding.mode,
    ...(funding.mode === "withQuote" && { maxQuote: requireRaw(quoteBudget + basketCap, "Maximum settlement spend") }),
    basket: {
      assets: rows.map((r) => r.address),
      amounts: rows.map((r) => r.amount),
      routes: rows.map((r) => r.executionRoute ?? []),
      ...(funding.mode === "withQuote" &&
        rows.every((r) => r.typedRoute) && { executionRoutes: rows.map((r) => r.typedRoute!) }),
    },
    revenue: {
      denominator: Number(vaultShare),
      accumulation: Number(accumulation),
      retirement: Number(retirement),
      minStrategyQuote,
    },
    venueOptions: {
      buyTaxRate: parseTokenAmount(form.buyTax, 6),
      sellTaxRate: parseTokenAmount(form.sellTax, 6),
      dividendAllocationShare: holders * 10000n,
      minimumDividendHolding: minimumHolding,
      antiSnipeEnabled: funding.antiSnipeEnabled,
      metadataEditable: false,
    },
  };
  return { draft, rows, backingBudget, basketCap, reserveShares: cap - seedShares, minimumHolding };
}

export async function prepareOriginalLaunch(
  backend: LiveBackend,
  account: Address,
  form: CreateForm,
  funding: LaunchFunding,
  salt?: `0x${string}`,
) {
  const { provider, manifest } = backend;
  requireExecution(manifest);
  if (manifest.venue !== "clanker" || (await provider.getNetwork()).chainId !== BigInt(manifest.chainId))
    throw new Error("Select the configured launchpad network.");
  if (!form.picks.length || form.picks.length > 10) throw new Error("Choose one to ten basket assets.");
  const head = await provider.getBlock("latest");
  if (!head?.hash) throw new Error("Pricing block is unavailable.");
  const block: BlockRef = { number: head.number, hash: head.hash, timestamp: head.timestamp };
  const at = { blockTag: block.number };
  const executor = new Contract(manifest.contracts.executor, EXECUTOR_ABI, provider);
  const [manager, quote] = await Promise.all([
    executor.manager(at),
    backend.readToken(manifest.settlementToken, block),
  ]);
  const candidates = await Promise.all(
    form.picks.map(async (pick) => {
      const address = asAddress(pick.asset);
      const configured = manifest.assets?.find((asset) => sameAddress(asset.address, address))?.routes;
      const [token, eligibility] = await Promise.all([
        backend.readToken(address, block),
        assessConstituent(
          provider,
          manifest,
          address,
          block,
          configured?.length ? configured : undefined,
          backend.deployments,
        ),
      ]);
      // A reviewed path may still provide an active spot mark for in-kind funding
      // when the executor disallows swaps. Never encode that path in the launch.
      const route = eligibility.route ?? configured ?? [];
      if (funding.mode === "withQuote" && !eligibility.route && manifest.executionVersion !== 2)
        throw new Error(
          `${address}: ${eligibility.routeReason || "No verified settlement route"}. Settlement funding requires an executable route.`,
        );
      const v3 =
        manifest.executionVersion === 2 && !eligibility.route
          ? await discoverV3BasketRoutes(provider, address, block)
          : undefined;
      return { token, route, eligibility, v3 };
    }),
  );
  const keys = candidates.flatMap(({ route, eligibility }) => [
    ...route,
    ...(eligibility.pricingPool ? [eligibility.pricingPool] : []),
  ]);
  const states = await readV4SpotStates(provider, manager, keys, block);
  const priced = await Promise.all(
    candidates.map(async ({ token, route, eligibility, v3 }) => {
      const ratio = sameAddress(quote.address, token.address)
        ? { numerator: 1n, denominator: 1n }
        : (v3?.candidates[0]?.spotRatio ??
          spotRatioForRoute(quote.address, token.address, route, states) ??
          (await registeredLaunchSpot(
            provider,
            quote.address,
            token.address,
            block,
            eligibility.legacyPool,
            eligibility.pricingPool,
            states,
          )));
      if (!ratio) throw new Error(`No active settlement price for ${token.address} at block ${block.number}.`);
      const typedRoute: ExecutionRoute | undefined =
        manifest.executionVersion === 2
          ? eligibility.route
            ? { kind: "v4", pools: eligibility.route }
            : v3?.candidates[0]?.route
          : undefined;
      return { token, ratio, executionRoute: eligibility.route, typedRoute };
    }),
  );
  const built = buildOriginalLaunch(form, funding, quote, BigInt(manifest.maxSupply), priced);
  if (manifest.executionVersion === 2 && funding.mode === "withQuote") {
    let quotedTotal = 0n;
    for (const row of built.rows) {
      const candidate = candidates.find((c) => sameAddress(c.token.address, row.address))!;
      if (candidate.v3) {
        const quoteResult = await quoteV3BasketCandidates(provider, candidate.v3, row.amount, block);
        if (quoteResult.status !== "available")
          throw new Error(`No executable USDC quote for ${row.token.symbol} at this basket amount.`);
        row.typedRoute = quoteResult.route;
        quotedTotal += quoteResult.amountIn;
      } else {
        if (row.typedRoute?.kind !== "v4") throw new Error(`Missing V4 route for ${row.token.symbol}.`);
        quotedTotal += await quoteV4BasketExactOutput(
          provider,
          quote.address,
          row.address,
          row.typedRoute.pools,
          row.amount,
          block,
        );
      }
    }
    built.basketCap = (quotedTotal * (BPS + percent(form.slippage)) + BPS - 1n) / BPS;
    built.draft.maxQuote = built.draft.quoteBudget + built.basketCap;
    built.draft.basket.executionRoutes = built.rows.map((r) => {
      if (!r.typedRoute) throw new Error(`No executable route for ${r.token.symbol}.`);
      return r.typedRoute;
    });
  }
  if ((await provider.getBlock(block.number))?.hash !== block.hash)
    throw new Error("Pricing block changed. Prepare again.");
  const plan = await backend.prepareLaunch(account, { ...built.draft, ...(salt && { salt }) });
  return { ...built, block, quote, plan };
}
export type OriginalLaunchReview = Awaited<ReturnType<typeof prepareOriginalLaunch>>;

export async function reprepareApprovedLaunch(
  backend: LiveBackend,
  review: OriginalLaunchReview,
  onProgress?: (progress: Progress) => void,
) {
  const { plan, draft } = review;
  if (plan.simulation !== "needs-approval" || plan.blockers.length || !plan.nativePlan)
    throw new Error("Review a launch that requires bounded approval first.");
  await backend.approve(plan, onProgress);
  const { salt, deadline } = plan.nativePlan.launchConfig;
  const refreshed = await backend.prepareLaunch(plan.binding.account, { ...draft, salt, deadline });
  if (
    !sameAddress(plan.transaction.to, refreshed.transaction.to) ||
    plan.transaction.data !== refreshed.transaction.data ||
    plan.transaction.value !== refreshed.transaction.value
  )
    throw new Error("Launch terms changed after approval. Review the new terms before submitting.");
  return { ...review, plan: refreshed };
}

export async function verifyOriginalLaunch(backend: LiveBackend, plan: PreparedAction, result: ExecutionResult) {
  const { draft, nativePlan } = plan;
  if (
    !draft ||
    !nativePlan ||
    !result.createdVault ||
    !result.createdToken ||
    !sameAddress(nativePlan.predictedVault, result.createdVault) ||
    !sameAddress(nativePlan.predictedToken, result.createdToken)
  )
    throw new Error("Missing or mismatched confirmed launch identity.");
  const receipt = await backend.provider.getTransactionReceipt(result.hash);
  if (!receipt || receipt.hash !== result.hash || receipt.blockNumber !== result.blockNumber)
    throw new Error("Launch receipt is unavailable.");
  return checkLaunchReceipt(backend, receipt, plan.binding.account, {
    transaction: plan.transaction,
    vault: result.createdVault,
    token: result.createdToken,
    assets: draft.basket.assets,
    amounts: draft.basket.amounts,
    executionRoutes: draft.basket.executionRoutes,
    seedShares: draft.seedShares,
    minCreatorShares: draft.minCreatorShares,
    maxSupply: nativePlan.launchConfig.maxSupply,
  });
}
