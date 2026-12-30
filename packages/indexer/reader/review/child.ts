// The shared valuation adapters consume ethers CommonJS providers.
import ethers = require("ethers");
const { Contract, Interface, ZeroAddress, ZeroHash, isError, isHexString, keccak256 } = ethers;
type JsonRpcProvider = ethers.JsonRpcProvider;
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI } from "../../../fusion-read/src/indexAbi.js";
import type { IndexedVaultDeployment } from "../../../fusion-read/src/indexDeployment.js";
import { asAddress, sameAddress } from "../../../fusion-read/src/readAddress.js";
import { BASE_USDC } from "../../../fusion-read/src/routeQuotes.js";
import type { BlockRef } from "../../../fusion-read/src/types.js";
import { readVaultRoute, vaultMarketRatio } from "../../../fusion-read/src/vaultRoutes.js";

const vaultFactory = new Interface(FEE_VAULT_FACTORY_ABI);
const encodeLaunch = (creation: object) => vaultFactory.encodeFunctionData("createPortfolio", [creation]);
const preview = new Interface([
  "function simulate(bytes creation) returns(address target,bytes32 creationHash,uint256 spent,uint256 shares,uint256 deposited,uint256 received)",
  "error PurchaseFailed()",
  "error DepositFailed()",
  "error SaleFailed()",
]);
const budget = 5_000_000n;
export type Admission = "eligible" | "unavailable" | "unknown";
/** A read that failed, or a revert that the preview doesn't declare, with what was thrown. */
export interface ProbeFailure {
  code: "PROBE_FAILED";
  cause: unknown;
}

/** Where to try the child, and how many children share the budget. */
export interface Probe {
  manifest: IndexedVaultDeployment;
  provider: JsonRpcProvider;
  block: BlockRef;
  count: number;
  signal: AbortSignal;
}

/** Discarded launch, deposit and sale in one eth_call. Never register routes during discovery. */
export async function probeCandidate(
  { address, supply, tokens, tvl }: { address: string; supply: bigint; tokens: string[]; tvl: bigint },
  { manifest, provider, block, count, signal }: Probe,
): Promise<Result<Admission, ProbeFailure>> {
  if (!supply) return ok("unavailable");
  const at = { blockTag: block.number };
  const vault = new Contract(address, FEE_VAULT_ABI, provider);
  try {
    const [funded, closed] = await Promise.all([vault.funded(at), vault.closed(at)]);
    if (funded !== true || closed !== false) return ok("unavailable");
    for (const holding of tokens) {
      if (signal.aborted) return ok("unknown");
      if (sameAddress(holding, BASE_USDC)) continue;
      const token = asAddress(holding);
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
    let amount = tvl ? (supply * limit * 10n ** 12n * 9n) / (10n * tvl) : 10n ** 17n;
    for (let i = 0; i < 5 && amount > 0n; i++, amount /= 2n) {
      if (signal.aborted) return ok("unknown");
      const creation = encodeLaunch({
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
