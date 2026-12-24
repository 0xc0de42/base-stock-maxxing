import {
  Contract,
  Interface,
  ZeroAddress,
  ZeroHash,
  isError,
  isHexString,
  keccak256,
  parseUnits,
  type JsonRpcProvider,
} from "ethers";
import type { AssetRow } from "@fusion/catalog-contracts";
import { ALLOCATOR_ABI, STRATEGY_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";
import type { StrategyDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import { asAddress, sameAddress } from "../../../packages/fusion-read/src/readAddress";
import { BASE_USDC } from "../../../packages/fusion-read/src/routeQuotes";
import type { BlockRef } from "../../../packages/fusion-read/src/types";
import { readVaultRoute, vaultMarketRatio } from "../../../packages/fusion-read/src/vaultRoutes";

const factory = new Interface(STRATEGY_FACTORY_ABI);
const preview = new Interface([
  "function simulate(bytes creation) returns(address target,bytes32 creationHash,uint256 spent,uint256 shares,uint256 deposited,uint256 received)",
  "error PurchaseFailed()",
  "error DepositFailed()",
  "error SaleFailed()",
]);
const budget = 5_000_000n;
export type Admission = "eligible" | "unavailable" | "unknown";

/** Discarded launch, deposit and sale in one eth_call. Never register routes during discovery. */
export async function probeChild(
  row: AssetRow,
  manifest: StrategyDeployment,
  provider: JsonRpcProvider,
  block: BlockRef,
  count: number,
  signal: AbortSignal,
): Promise<Admission> {
  const ext = row.extension;
  if (
    ext.kind !== "fusion" ||
    !ext.factory ||
    !sameAddress(ext.factory, manifest.contracts.factory) ||
    ext.basket?.composition !== "standard" ||
    ext.basket.supply.kind !== "some" ||
    !sameAddress(BASE_USDC, manifest.settlementToken)
  )
    return "unknown";
  const supply = BigInt(ext.basket.supply.value);
  if (!supply) return "unavailable";
  const address = row.identity.address;
  const at = { blockTag: block.number };
  const vault = new Contract(address, STRATEGY_VAULT_ABI, provider);
  try {
    const [funded, closed, allocatorAddress] = await Promise.all([
      vault.funded(at),
      vault.closed(at),
      vault.allocator(at),
    ]);
    if (funded !== true || closed !== false || !isHexString(allocatorAddress, 20)) return "unavailable";
    const allocator = new Contract(allocatorAddress, ALLOCATOR_ABI, provider);
    const [owner, settlement, hash] = await Promise.all([
      allocator.vault(at),
      allocator.settlement(at),
      allocator.routeConfigHash(at),
    ]);
    if (!sameAddress(owner, address) || !sameAddress(settlement, BASE_USDC) || hash !== manifest.routeConfigHash)
      return "unknown";
    for (const holding of ext.basket.holdings) {
      if (signal.aborted) return "unknown";
      if (holding.kind !== "token" || sameAddress(holding.address, BASE_USDC)) continue;
      const token = asAddress(holding.address);
      const route = await readVaultRoute(
        provider,
        manifest.contracts.factory,
        manifest.contracts.executor,
        BASE_USDC,
        token,
        block,
      );
      if (route.kind === "index") return "unknown";
      const price = await vaultMarketRatio(provider, BASE_USDC, token, route, block);
      if (!price || price.numerator <= 0n || price.denominator <= 0n) return "unavailable";
    }
    const limit = (budget * 10000n) / 10100n / BigInt(count);
    const tvl =
      ext.backing.status === "available" && ext.backing.value.coverage === "complete"
        ? parseUnits(ext.backing.value.amount, 18)
        : 0n;
    let amount = tvl ? (supply * limit * 10n ** 12n * 9n) / (10n * tvl) : 10n ** 17n;
    for (let i = 0; i < 5 && amount > 0n; i++, amount /= 2n) {
      if (signal.aborted) return "unknown";
      const creation = factory.encodeFunctionData("createPortfolio", [
        {
          name: "Eligibility",
          symbol: "CHECK",
          metadataURI: "",
          salt: ZeroHash,
          assets: [address],
          amounts: [amount],
          maxQuote: budget,
          deadline: BigInt(block.timestamp) + 300n,
          fees: { depositRate: 2000000, withdrawalRate: 2000000, accumulationBps: 7000 },
        },
        [7000, 3000, 0, 0, 0],
      ]);
      const data = preview.encodeFunctionData("simulate", [creation]);
      try {
        const raw = await provider.call({ ...at, from: ZeroAddress, to: manifest.preview, data });
        if (!isHexString(raw, 192)) return "unknown";
        const out = preview.decodeFunctionResult("simulate", raw);
        const principal = out.shares / 10n ** 12n;
        if (
          !sameAddress(out.target, manifest.contracts.factory) ||
          out.creationHash !== keccak256(creation) ||
          !principal ||
          out.shares !== principal * 10n ** 12n ||
          out.spent !== (principal * 100n + 97n) / 98n ||
          out.deposited <= 0n ||
          out.deposited > budget ||
          out.received <= 0n
        )
          return "unknown";
        if (out.spent <= limit) return "eligible";
      } catch (error) {
        if (!isError(error, "CALL_EXCEPTION") || !isHexString(error.data, 4) || !preview.parseError(error.data))
          return "unknown";
      }
    }
    return "unavailable";
  } catch {
    return "unknown";
  }
}
