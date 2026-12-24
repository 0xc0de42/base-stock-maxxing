import { AbiCoder, Contract, isHexString, keccak256, ZeroAddress, type AbstractProvider } from "ethers";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI, STRATEGY_ROUTES } from "./indexAbi";
import type { StrategyDeployment } from "./indexDeployment";
import { sameAddress } from "./readAddress";

const launchCap = 5_000_000n;
// keccak256(LocalStrategyVaultPreview.deployedBytecode), solc 0.8.39, Cancun, via IR, 200 runs.
// The preview stores its bindings in storage, so the runtime is identical across factories.
// The bytecode embeds a hash of every imported source, so regenerating A3StockPools.sol needs a new entry here.
const strategyPreviewRuntimes = new Set([
  "0x899b4c6c0e4419c34ec352d96e2b0ce0eaa41c4260b2030d642ee7fa9fc5520a",
  // Deployments made with 14 stocks. The executable code is the same, only the embedded source hashes differ.
  "0xf28715e9cd4915f03c76026fb2ed16a6a826db17f2b6d1721dd7a99c0e04b28a",
]);
const policyAbi = [
  "function settlementToken() view returns(address)",
  "function routePolicyVersion() view returns(uint256)",
  "function verifier() view returns(address)",
];
const previewAbi = [
  "function executionVersion() view returns(uint256)",
  "function factory() view returns(address)",
  "function funder() view returns(address)",
  "function routeConfigHash() view returns(bytes32)",
];

export class StrategyWiringError extends Error {
  readonly code = "STRATEGY_WIRING_MISMATCH";
}

function nonzeroAddress(value: unknown): value is string {
  return isHexString(value, 20) && value !== ZeroAddress;
}

function amounts(value: unknown, count: number): value is bigint[] {
  return Array.isArray(value) && value.length === count &&
    value.every(amount => typeof amount === "bigint" && amount >= 0n);
}

// Every strategy offered in the browser must be configurable by the allocator.
function verifyRoutes(manifest: StrategyDeployment, routes: unknown) {
  if (!Array.isArray(routes) || routes.length !== 7 || !routes.slice(0, 3).every(nonzeroAddress))
    throw new StrategyWiringError("Invalid strategy destinations.");
  const [reserved, thresholds, maximums, fees]: unknown[] = routes.slice(3);
  if (!Array.isArray(reserved) || reserved.length !== 3 || !reserved.every(value => value === ZeroAddress) ||
      !amounts(thresholds, 3) || !amounts(maximums, 3) || !amounts(fees, 2) ||
      thresholds[0] === 0n || maximums[0] < thresholds[0] ||
      [...thresholds.slice(1), ...maximums.slice(1), ...fees].some(value => value !== 0n))
    throw new StrategyWiringError("Invalid Avantis limits or nonzero reserved routes.");
  const encoded = AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [manifest.settlementToken, routes]);
  if (keccak256(encoded) !== manifest.routeConfigHash)
    throw new StrategyWiringError("Strategy route configuration mismatch.");
}

/** The caller rechecks its block hash after all number-tagged contract reads. */
export async function verifyStrategyWiring(provider: AbstractProvider, manifest: StrategyDeployment,
  blockNumber: number): Promise<void> {
  if (manifest.executionVersion !== 6 || manifest.routePolicyVersion !== 1 || manifest.chainId !== 31337 ||
      !Number.isSafeInteger(blockNumber) || blockNumber < manifest.deploymentBlock ||
      (await provider.getNetwork()).chainId !== 31337n)
    throw new StrategyWiringError("Expected a local strategy vault deployment.");

  const { contracts, settlementToken } = manifest;
  const at = { blockTag: blockNumber };
  const factory = new Contract(contracts.factory, STRATEGY_FACTORY_ABI, provider);
  const executor = new Contract(contracts.executor, policyAbi, provider);
  const preview = new Contract(manifest.preview, previewAbi, provider);
  const [model, version, implementation, market, quote, cap, routes, policy, verifier, marketQuote,
    code, target, previewVersion, hash, funder] = await Promise.all([
    factory.issuanceModel(at), factory.executionVersion(at), factory.implementation(at), factory.executor(at),
    factory.settlementToken(at), factory.MAX_LAUNCH_USDC(at), factory.routeConfig(at),
    executor.routePolicyVersion(at), executor.verifier(at), executor.settlementToken(at),
    provider.getCode(manifest.preview, blockNumber), preview.factory(at), preview.executionVersion(at),
    preview.routeConfigHash(at), preview.funder(at),
  ]);
  if (model !== manifest.issuanceModel || version !== BigInt(manifest.executionVersion) || cap !== launchCap ||
      !sameAddress(implementation, contracts.implementation) || !sameAddress(market, contracts.executor) ||
      !sameAddress(quote, settlementToken) || !sameAddress(marketQuote, settlementToken) ||
      policy !== BigInt(manifest.routePolicyVersion) || !nonzeroAddress(verifier))
    throw new StrategyWiringError("Strategy factory or route policy mismatch.");
  verifyRoutes(manifest, routes);
  if (!isHexString(code, true) || !strategyPreviewRuntimes.has(keccak256(code)) || !sameAddress(target, contracts.factory) ||
      previewVersion !== version || hash !== manifest.routeConfigHash || !nonzeroAddress(funder))
    throw new StrategyWiringError("Strategy preview binding mismatch.");

  const token = new Contract(settlementToken, INDEX_ERC20_ABI, provider);
  const [balance, allowance] = await Promise.all([
    token.balanceOf(funder, at), token.allowance(funder, manifest.preview, at),
  ]);
  if (typeof balance !== "bigint" || balance < 2n * launchCap || allowance !== 2n * launchCap)
    throw new StrategyWiringError("Strategy preview funding is unavailable.");
}
