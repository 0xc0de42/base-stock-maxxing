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
import { err, ok, type AssetRow, type Result } from "@fusion/catalog-contracts";
import {
  ALLOCATOR_ABI,
  FEE_VAULT_ABI,
  FEE_VAULT_FACTORY_ABI,
  STRATEGY_FACTORY_ABI,
  STRATEGY_VAULT_ABI,
} from "../../../packages/fusion-read/src/indexAbi";
import type { IndexedVaultDeployment, StrategyDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import { asAddress, sameAddress } from "../../../packages/fusion-read/src/readAddress";
import { BASE_USDC } from "../../../packages/fusion-read/src/routeQuotes";
import type { BlockRef } from "../../../packages/fusion-read/src/types";
import { readVaultRoute, vaultMarketRatio } from "../../../packages/fusion-read/src/vaultRoutes";

const vaultFactory = new Interface(FEE_VAULT_FACTORY_ABI);
const strategyFactory = new Interface(STRATEGY_FACTORY_ABI);
/** The launch call of each version. Version 6 also takes the weights of its allocator. */
const encodeLaunch = {
  5: (creation: object) => vaultFactory.encodeFunctionData("createPortfolio", [creation]),
  6: (creation: object) => strategyFactory.encodeFunctionData("createPortfolio", [creation, [7000, 3000, 0, 0, 0]]),
} satisfies Record<IndexedVaultDeployment["executionVersion"], (creation: object) => string>;
const preview = new Interface([
  "function simulate(bytes creation) returns(address target,bytes32 creationHash,uint256 spent,uint256 shares,uint256 deposited,uint256 received)",
  "error PurchaseFailed()",
  "error DepositFailed()",
  "error SaleFailed()",
]);
const budget = 5_000_000n;
export type Admission = "eligible" | "unavailable" | "unknown";
/** A read that failed, or a revert that the preview doesn't declare, with what was thrown. */
interface ProbeFailure {
  code: "PROBE_FAILED";
  cause: unknown;
}

/** Where to try the child, and how many children share the budget. */
interface Probe {
  manifest: IndexedVaultDeployment;
  provider: JsonRpcProvider;
  block: BlockRef;
  count: number;
  signal: AbortSignal;
}

/** Only version 6: the child's allocator must be its own and use the deployment's routes. */
async function hasOwnAllocator(
  address: string,
  manifest: StrategyDeployment,
  provider: JsonRpcProvider,
  at: { blockTag: number },
): Promise<boolean> {
  const vault = new Contract(address, STRATEGY_VAULT_ABI, provider);
  const allocator = new Contract(await vault.allocator(at), ALLOCATOR_ABI, provider);
  const [owner, settlement, hash] = await Promise.all([
    allocator.vault(at),
    allocator.settlement(at),
    allocator.routeConfigHash(at),
  ]);
  return sameAddress(owner, address) && sameAddress(settlement, BASE_USDC) && hash === manifest.routeConfigHash;
}

/** Discarded launch, deposit and sale in one eth_call. Never register routes during discovery. */
export async function probeChild(
  row: AssetRow,
  { manifest, provider, block, count, signal }: Probe,
): Promise<Result<Admission, ProbeFailure>> {
  const ext = row.extension;
  if (
    ext.kind !== "fusion" ||
    !ext.factory ||
    !sameAddress(ext.factory, manifest.contracts.factory) ||
    ext.basket?.composition !== "standard" ||
    ext.basket.supply.kind !== "some" ||
    !sameAddress(BASE_USDC, manifest.settlementToken)
  )
    return ok("unknown");
  const supply = BigInt(ext.basket.supply.value);
  if (!supply) return ok("unavailable");
  const address = row.identity.address;
  const at = { blockTag: block.number };
  const vault = new Contract(address, FEE_VAULT_ABI, provider);
  try {
    const [funded, closed] = await Promise.all([vault.funded(at), vault.closed(at)]);
    if (funded !== true || closed !== false) return ok("unavailable");
    if (manifest.executionVersion === 6 && !(await hasOwnAllocator(address, manifest, provider, at)))
      return ok("unknown");
    for (const holding of ext.basket.holdings) {
      if (signal.aborted) return ok("unknown");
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
      if (route.kind === "index") return ok("unknown");
      const price = await vaultMarketRatio(provider, BASE_USDC, token, route, block);
      if (!price || price.numerator <= 0n || price.denominator <= 0n) return ok("unavailable");
    }
    const limit = (budget * 10000n) / 10100n / BigInt(count);
    const tvl =
      ext.backing.status === "available" && ext.backing.value.coverage === "complete"
        ? parseUnits(ext.backing.value.amount, 18)
        : 0n;
    let amount = tvl ? (supply * limit * 10n ** 12n * 9n) / (10n * tvl) : 10n ** 17n;
    for (let i = 0; i < 5 && amount > 0n; i++, amount /= 2n) {
      if (signal.aborted) return ok("unknown");
      const creation = encodeLaunch[manifest.executionVersion]({
        name: "Eligibility",
        symbol: "CHECK",
        metadataURI: "",
        salt: ZeroHash,
        assets: [address],
        amounts: [amount],
        maxQuote: budget,
        deadline: BigInt(block.timestamp) + 300n,
        fees: { depositRate: 2000000, withdrawalRate: 2000000, accumulationBps: 7000 },
      });
      const data = preview.encodeFunctionData("simulate", [creation]);
      try {
        const raw = await provider.call({ ...at, from: ZeroAddress, to: manifest.preview, data });
        if (!isHexString(raw, 192)) return ok("unknown");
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
          return ok("unknown");
        if (out.spent <= limit) return ok("eligible");
      } catch (error) {
        if (!isError(error, "CALL_EXCEPTION") || !isHexString(error.data, 4) || !preview.parseError(error.data))
          return err({ code: "PROBE_FAILED", cause: error });
      }
    }
    return ok("unavailable");
  } catch (cause) {
    return err({ code: "PROBE_FAILED", cause });
  }
}
