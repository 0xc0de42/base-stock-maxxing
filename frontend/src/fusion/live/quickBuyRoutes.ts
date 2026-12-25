import { Contract, Interface, isError, keccak256, ZeroAddress, type AbstractProvider } from "ethers";
import type { LiveBackend } from "./backend";
import { VAULT_ABI, FACTORY_ABI } from "./abi";
import baseRoute from "../../../config/base-usdt-route.json";
import type { Address, BlockRef, DeploymentManifest, Hex, PoolKey, UnsignedCall } from "./types";
import { asAddress, sameAddress } from "./units";
import { MARKET_BRIDGE_FEES } from "./valuation";
import { assessConstituent } from "./venues/constituent";

const WETH = "0x4200000000000000000000000000000000000006";
const REVIEWED_ROUTER_HASHES = new Set([
  "0x39f6d7d02541ad9ae857b4c99395f61d18c8f98dfa04038f9e749a1859007d8c",
  "0x061474473143fe59f67118d4699a5752725a95e41b97f1e0a16579e094d7a631",
  // Removing a comment in IFusionLaunchAdapter changed only the Solidity metadata.
  // Keep checking the full runtime, including that metadata, for each reviewed build.
  "0x791a555e3b73c4ceac26fbbfbb95bead214e3614d821361a73a0fd25a57864db",
]);
const KEY_TYPE = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const ROUTE_TYPE = `(address token,address paired,uint24 bridgeFee,uint24 legacyFee,bool legacy,${KEY_TYPE} key)`;
const routerAbi = new Interface([
  `function quote(${ROUTE_TYPE},uint256) returns(uint256)`,
  `function buy(${ROUTE_TYPE},uint256,uint256,uint256) returns(uint256)`,
]);
const legacyPoolAbi = [
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)",
];
const noKey: PoolKey = {
  currency0: asAddress(ZeroAddress),
  currency1: asAddress(ZeroAddress),
  hooks: asAddress(ZeroAddress),
  tickSpacing: 0,
  fee: 0,
};
interface BuyRoute {
  token: Address;
  paired: Address;
  bridgeFee: number;
  legacyFee: number;
  legacy: boolean;
  key: PoolKey;
}

function pairedCurrency(token: Address, currency0: string, currency1: string) {
  if (sameAddress(token, currency0)) return asAddress(currency1);
  if (sameAddress(token, currency1)) return asAddress(currency0);
  throw new Error("The registered swap pool does not contain the selected token.");
}

async function registeredRoute(
  provider: AbstractProvider,
  manifest: DeploymentManifest,
  token: Address,
  block: BlockRef,
  deployments?: DeploymentManifest[],
) {
  const eligibility = await assessConstituent(provider, manifest, token, block, [], deployments);
  const at = { blockTag: block.number };
  if (eligibility.vault) {
    const registered = await new Contract(manifest.contracts.factory, FACTORY_ABI, provider).vaultOf(token, at);
    if (!sameAddress(registered, eligibility.vault))
      throw new Error("Select this portfolio from its owning deployment before buying.");
  }
  const key = eligibility.pricingPool;
  let legacyFee = 0;
  let paired: Address;
  if (eligibility.legacyPool) {
    const pool = new Contract(eligibility.legacyPool, legacyPoolAbi, provider);
    const [a, b, fee] = await Promise.all([pool.token0(at), pool.token1(at), pool.fee(at)]);
    paired = pairedCurrency(token, a, b);
    legacyFee = Number(fee);
  } else {
    if (!key) throw new Error("The launch registry has no verified swap pool for this token.");
    paired = pairedCurrency(token, key.currency0, key.currency1);
  }
  const route: BuyRoute = {
    token,
    paired,
    legacyFee,
    legacy: !!eligibility.legacyPool,
    key: key ?? noKey,
    bridgeFee: 0,
  };
  return { route, decimals: eligibility.decimals, source: eligibility.source };
}

/** Replays the exact typed swap, including hooks and transfers, before allowance is required. */
export async function resolveQuickBuyRoute(
  provider: AbstractProvider,
  manifest: DeploymentManifest,
  token: Address,
  account: Address,
  amountIn: bigint,
  block: BlockRef,
  deployments?: DeploymentManifest[],
  backend?: LiveBackend,
) {
  const issuance = backend && (await backend.quoteNativeDeposit(token, amountIn, block));
  if (issuance)
    return {
      kind: "issuance" as const,
      spender: issuance.vault,
      expectedOut: issuance.shares,
      decimals: issuance.decimals,
      label: "USDC → proportional vault backing → shares",
      buildTransaction(minimum: bigint, deadline: number): UnsignedCall {
        if (
          minimum <= 0n ||
          minimum > issuance.shares ||
          !Number.isSafeInteger(deadline) ||
          deadline <= block.timestamp
        )
          throw new Error("Invalid issuance minimum or deadline.");
        return {
          to: issuance.vault,
          data: new Interface(VAULT_ABI).encodeFunctionData("depositQuote", [minimum, amountIn, deadline]) as Hex,
          value: 0n,
        };
      },
    };
  if (!sameAddress(manifest.settlementToken, baseRoute.usdc))
    throw new Error("Quick Buy requires Base USDC settlement.");
  if (!manifest.quickBuyRouter) throw new Error("This deployment has no Quick Buy router configured.");
  if (amountIn <= 0n || amountIn >= 1n << 127n) throw new Error("Enter a positive USDC spend within the swap limit.");
  const spender = asAddress(manifest.quickBuyRouter);
  const code = await provider.getCode(spender, block.number);
  if (!REVIEWED_ROUTER_HASHES.has(keccak256(code)))
    throw new Error("Quick Buy router bytecode differs from the reviewed deployment.");
  const { route, decimals, source } = await registeredRoute(provider, manifest, asAddress(token), block, deployments);
  const direct = sameAddress(route.paired, baseRoute.usdc);
  const router = new Contract(spender, routerAbi, provider);
  const at = { from: asAddress(account), blockTag: block.number };
  // Prefer the canonical USDC/WETH 0.05% bridge used by portfolio valuation.
  // Other registered quote currencies can use a liquid canonical V3 fee tier.
  const fees = direct ? [0] : MARKET_BRIDGE_FEES;
  let expectedOut = 0n;
  for (const fee of fees) {
    route.bridgeFee = fee;
    try {
      expectedOut = await router.quote.staticCall(route, amountIn, at);
    } catch (error) {
      // Missing revert data can indicate an archive-node timeout. Trying other
      // pools would conceal that failure and repeat the expensive hook reads.
      if (!isError(error, "CALL_EXCEPTION") || error.data === null) throw error;
      continue;
    }
    if (expectedOut > 0n) break;
  }
  if (expectedOut <= 0n) throw new Error("No executable USDC quote for this amount in the registered pool.");
  if ((await provider.getBlock(block.number))?.hash !== block.hash)
    throw new Error("Quick Buy quote block was reorganized.");
  const bridge = sameAddress(route.paired, ZeroAddress)
    ? "WETH → ETH"
    : sameAddress(route.paired, WETH)
      ? "WETH"
      : route.paired;
  const venue =
    source === "fusion"
      ? "Fusion"
      : source === "stock"
        ? "Stock"
        : source === "settlement"
          ? "USDC"
          : `Clanker ${source.slice("clanker-".length)}`;
  return {
    kind: "swap" as const,
    spender,
    expectedOut,
    decimals,
    label: `USDC → ${direct ? "" : bridge + " → "}${venue} · Uniswap ${route.legacy ? "V3" : "V4"}`,
    buildTransaction(minimum: bigint, deadline: number): UnsignedCall {
      if (minimum <= 0n || minimum > expectedOut || !Number.isSafeInteger(deadline) || deadline <= block.timestamp)
        throw new Error("Invalid Quick Buy minimum or deadline.");
      return {
        to: spender,
        data: routerAbi.encodeFunctionData("buy", [route, amountIn, minimum, deadline]) as Hex,
        value: 0n,
      };
    },
  };
}
