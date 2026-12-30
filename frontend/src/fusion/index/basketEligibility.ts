import { Interface, ZeroHash } from "ethers";
import { isNativeRoute, none, some, type Option } from "@fusion/catalog-contracts";
import { BASE_USDC, BASKET_WETH } from "../../../../packages/fusion-read/src/routeQuotes";
import { isRetryableConstituentError } from "../live/constituentAvailability";
import type { Address, BlockRef } from "../live/types";
import { errorMessage, sameAddress } from "../live/units";
import { FEE_VAULT_FACTORY_ABI } from "./abi";
import { previewBasket } from "./basketPreview";
import type { IndexClient } from "./client";
import { DEFAULT_VAULT_FEES, vaultPrincipal } from "./feePolicy";
import { unavailableReasons } from "./routeCheck";
import type { IndexRoute } from "./types";
import { VAULT_FIRST_PURCHASE_RAW } from "./vaultFees";

export type BasketEligibility =
  | { status: "checking" }
  | { status: "stale" }
  | { status: "available"; description: string }
  | { status: "unavailable"; reason: string }
  | { status: "error"; reason: string };
export type Eligibility = Exclude<BasketEligibility, { status: "checking" }>;
type Resolved = Awaited<ReturnType<IndexClient["route"]>>;
const factory = new Interface(FEE_VAULT_FACTORY_ABI);
const { budget, slippageBps } = VAULT_FIRST_PURCHASE_RAW;
const fees = DEFAULT_VAULT_FEES;
type EligibilityError = Extract<Eligibility, { status: "error" }>;
const retry = (reason: string): EligibilityError => ({ status: "error", reason });
const unavailable = (reason: string): Eligibility => ({ status: "unavailable", reason });
const snapshotChanged = () => retry("The route confirmation changed. Refresh eligibility.");

function description(route: IndexRoute): string {
  switch (route.kind) {
    case "v3":
      return route.fees.length === 2 ? "USDC → WETH → asset · V3" : "USDC → asset · V3";
    case "v4":
      if (isNativeRoute(route.pools)) return "USDC → ETH → asset · V4";
      return route.pools.length
        ? `USDC · ${route.pools.length} swap${route.pools.length === 1 ? "" : "s"} · V4`
        : "USDC";
    case "aerodrome":
      return "USDC → stock · Aerodrome";
    case "index":
      return "USDC → index shares";
  }
}

function supportedPath(route: IndexRoute, token: Address, policy: 1 | 2 | undefined): boolean {
  if (route.kind === "v4" && isNativeRoute(route.pools, token)) return policy === 2;
  if (route.kind === "index") return sameAddress(route.address, token);
  if (route.kind === "aerodrome") return true;
  const hops = route.kind === "v3" ? route.fees.length : route.pools.length;
  if (hops === 0) return route.kind === "v4" && sameAddress(token, BASE_USDC);
  if (hops > 2) return false;
  const path = hops === 2 ? [BASE_USDC, BASKET_WETH, token] : [BASE_USDC, token];
  if (route.kind === "v3")
    return route.tokens.length === path.length && route.tokens.every((t, i) => sameAddress(t, path[i]));
  return route.pools.every(
    ({ currency0, currency1 }, i) =>
      (sameAddress(currency0, path[i]) && sameAddress(currency1, path[i + 1])) ||
      (sameAddress(currency1, path[i]) && sameAddress(currency0, path[i + 1])),
  );
}

/** Only the simulated launch can price a nested basket whose assets share a pool. */
async function separateCost(
  client: IndexClient,
  token: Address,
  route: IndexRoute,
  amount: bigint,
  block: BlockRef,
): Promise<Option<bigint>> {
  try {
    return some(await client.cost(token, route, amount, block));
  } catch (error) {
    if (
      route.kind === "index" &&
      client.manifest.executionVersion !== 2 &&
      client.manifest.routePolicyVersion !== undefined &&
      error instanceof Error &&
      "code" in error &&
      error.code === "SHARED_LIQUIDITY"
    )
      return none();
    throw error;
  }
}

/** The picker only knows addresses. Probe an equal share with default fees. The final
 * review independently simulates the complete basket at the creator's actual weights. */
async function probe({
  client,
  block,
  token,
  count,
  resolved: { route, ratio },
}: {
  client: IndexClient;
  block: BlockRef;
  token: Address;
  count: number;
  resolved: Resolved;
}): Promise<Eligibility> {
  const available: Eligibility = { status: "available", description: description(route) };
  const { manifest } = client;
  if (manifest.executionVersion === 2) return available;
  if (!supportedPath(route, token, manifest.routePolicyVersion))
    return unavailable(unavailableReasons.UNSUPPORTED_POOL);
  if (ratio.numerator <= 0n || ratio.denominator <= 0n) return unavailable(unavailableReasons.INSUFFICIENT_LIQUIDITY);

  const spendLimit = (budget * 10_000n) / (10_000n + slippageBps) / BigInt(count);
  const cap = vaultPrincipal(spendLimit, fees.depositRate);
  let amount = (cap * ratio.numerator) / ratio.denominator;
  for (let attempt = 0; attempt < 5 && amount > 0n; attempt++) {
    const estimate = await separateCost(client, token, route, amount, block);
    if (estimate.kind === "some") {
      const cost = estimate.value;
      if (cost <= 0n) break;
      if (cost > cap) {
        amount = (amount * cap) / cost;
        continue;
      }
    }
    if (manifest.routePolicyVersion === undefined) {
      return (await client.proceeds(token, route, amount, block)) > 0n
        ? available
        : unavailable(unavailableReasons.SALE_FAILED);
    }
    // Only eth_call. The preview contract checks funded, open, same-factory leaf
    // admission and sells after depositing, even if a child has tiny initial supply.
    const config = {
      name: "Eligibility",
      symbol: "CHECK",
      metadataURI: "",
      salt: ZeroHash,
      assets: [token],
      amounts: [amount],
      maxQuote: budget,
      deadline: BigInt(block.timestamp) + 300n,
      fees,
    };
    const creation = factory.encodeFunctionData("createPortfolio", [config]);
    const result = await previewBasket(client.provider, {
      address: manifest.preview,
      factory: manifest.contracts.factory,
      creation,
      blockNumber: block.number,
      budget,
      rate: fees.depositRate,
      slippageBps,
    });
    let spent: bigint;
    if (result.kind === "error") {
      const failure = result.error;
      if (failure.code === "PURCHASE" && estimate.kind === "none") {
        // Without an estimate the first size leaves out the nested basket's own fee. Resize as a launch does.
        await client.unchanged(block);
        amount = (amount * 95n) / 100n;
        continue;
      }
      if (failure.code !== "SLIPPAGE") {
        return failure.code === "UNAVAILABLE" || failure.code === "INVALID"
          ? retry(failure.message)
          : unavailable(failure.message);
      }
      spent = failure.spent;
    } else spent = result.value.spent;
    if (spent <= spendLimit) return available;
    await client.unchanged(block);
    amount = (amount * spendLimit) / spent;
  }
  return unavailable(unavailableReasons.INSUFFICIENT_LIQUIDITY);
}

export interface EligibilityRequest {
  client: IndexClient;
  block: BlockRef;
  token: Address;
  count: number;
  signal: AbortSignal;
}

export async function checkIndexBasketEligibility({
  client,
  block,
  token,
  count,
  signal,
}: EligibilityRequest): Promise<Eligibility> {
  const { manifest } = client;
  async function classifyFailure(error: unknown): Promise<Eligibility> {
    try {
      await client.unchanged(block); // expected: Any failure to verify the snapshot invalidates the eligibility result.
    } catch {
      return snapshotChanged();
    }
    return isRetryableConstituentError(error) ? retry(errorMessage(error)) : unavailable(errorMessage(error));
  }
  try {
    await client.validate(block);
    if (manifest.executionVersion !== 2) {
      if (!sameAddress(manifest.settlementToken, BASE_USDC)) return unavailable(unavailableReasons.WRONG_DEPLOYMENT);
      const earlier = [manifest.previousIndexDeployment, ...(manifest.previousVaultDeployments ?? [])];
      const factories = earlier.flatMap((entry) => (entry ? [entry.contracts.factory] : []));
      if (factories.length && (await client.isPreviousPortfolio(token, block, factories)))
        return unavailable("This portfolio belongs to an earlier factory and cannot be nested here.");
    }
    if (signal.aborted) return snapshotChanged();
    const resolved = await client.route(token, block);
    const result = await probe({ client, block, token, count, resolved });
    await client.unchanged(block);
    return result;
  } catch (error) {
    return classifyFailure(error);
  }
}
