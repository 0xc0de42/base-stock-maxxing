import { AbiCoder, Contract, isHexString, keccak256, ZeroAddress, type AbstractProvider } from "ethers";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI, STRATEGY_FACTORY_ABI, STRATEGY_ROUTES } from "./indexAbi";
import type { IndexedVaultDeployment, StrategyDeployment } from "./indexDeployment";
import { sameAddress } from "./readAddress";

const launchCap = 5_000_000n;
// keccak256(deployedBytecode) of the local preview contracts, solc 0.8.39, Cancun, via IR, 200 runs.
// A preview keeps its bindings in storage, so its runtime is identical across factories.
export const PREVIEW_RUNTIME_HASHES = {
  /** LocalVaultPreview */
  5: "0x67aa5e94061f37077d5390a8a0d45c8ff9f67e554b9a6a03ca58baa625eae1e3",
  /** LocalStrategyVaultPreview */
  6: "0x4399fa8cadc7f58e5ef149211d82c0e6f088956ad05c5dcdf3e1b6af79e6c369",
} satisfies Record<IndexedVaultDeployment["executionVersion"], string>;
const factoryAbi = [...INDEX_FACTORY_ABI, "function MAX_LAUNCH_USDC() view returns(uint256)"];
const policyAbi = [
  "function settlementToken() view returns(address)",
  "function routePolicyVersion() view returns(uint256)",
  "function verifier() view returns(address)",
];
const previewAbi = [
  "function factory() view returns(address)",
  "function funder() view returns(address)",
];
const strategyPreviewAbi = [
  "function executionVersion() view returns(uint256)",
  "function routeConfigHash() view returns(bytes32)",
];

export class VaultWiringError extends Error {
  readonly code = "VAULT_WIRING_MISMATCH";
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
    throw new VaultWiringError("Invalid strategy destinations.");
  const [reserved, thresholds, maximums, fees]: unknown[] = routes.slice(3);
  if (!Array.isArray(reserved) || reserved.length !== 3 || !reserved.every(value => value === ZeroAddress) ||
      !amounts(thresholds, 3) || !amounts(maximums, 3) || !amounts(fees, 2) ||
      thresholds[0] === 0n || maximums[0] < thresholds[0] ||
      [...thresholds.slice(1), ...maximums.slice(1), ...fees].some(value => value !== 0n))
    throw new VaultWiringError("Invalid Avantis limits or nonzero reserved routes.");
  const encoded = AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [manifest.settlementToken, routes]);
  if (keccak256(encoded) !== manifest.routeConfigHash)
    throw new VaultWiringError("Strategy route configuration mismatch.");
}

/** The part of the wiring that only version 6 has: its allocator routes, which its preview repeats. */
async function verifyStrategyRoutes(provider: AbstractProvider, manifest: StrategyDeployment, at: { blockTag: number }) {
  const factory = new Contract(manifest.contracts.factory, STRATEGY_FACTORY_ABI, provider);
  const preview = new Contract(manifest.preview, strategyPreviewAbi, provider);
  const [routes, version, hash] = await Promise.all([
    factory.routeConfig(at), preview.executionVersion(at), preview.routeConfigHash(at),
  ]);
  verifyRoutes(manifest, routes);
  if (version !== BigInt(manifest.executionVersion) || hash !== manifest.routeConfigHash)
    throw new VaultWiringError("Strategy preview binding mismatch.");
}

/** Every address, limit and funding that a launch relies on, read at one block.
 * The caller rechecks its block hash after all number-tagged contract reads. */
export async function verifyVaultWiring(provider: AbstractProvider, manifest: IndexedVaultDeployment,
  blockNumber: number): Promise<void> {
  if (manifest.routePolicyVersion !== 1 || manifest.chainId !== 31337 ||
      !Number.isSafeInteger(blockNumber) || blockNumber < manifest.deploymentBlock ||
      (await provider.getNetwork()).chainId !== 31337n)
    throw new VaultWiringError("Expected a local indexed vault deployment.");

  const { contracts, settlementToken } = manifest;
  const at = { blockTag: blockNumber };
  const factory = new Contract(contracts.factory, factoryAbi, provider);
  const executor = new Contract(contracts.executor, policyAbi, provider);
  const preview = new Contract(manifest.preview, previewAbi, provider);
  const [model, version, implementation, market, quote, cap, policy, verifier, marketQuote, code, target, funder] =
    await Promise.all([
      factory.issuanceModel(at), factory.executionVersion(at), factory.implementation(at), factory.executor(at),
      factory.settlementToken(at), factory.MAX_LAUNCH_USDC(at),
      executor.routePolicyVersion(at), executor.verifier(at), executor.settlementToken(at),
      provider.getCode(manifest.preview, blockNumber), preview.factory(at), preview.funder(at),
    ]);
  if (model !== manifest.issuanceModel || version !== BigInt(manifest.executionVersion) || cap !== launchCap ||
      !sameAddress(implementation, contracts.implementation) || !sameAddress(market, contracts.executor) ||
      !sameAddress(quote, settlementToken) || !sameAddress(marketQuote, settlementToken) ||
      policy !== BigInt(manifest.routePolicyVersion) || !nonzeroAddress(verifier))
    throw new VaultWiringError("Vault factory or route policy mismatch.");
  if (manifest.executionVersion === 6) await verifyStrategyRoutes(provider, manifest, at);
  if (!isHexString(code, true) || keccak256(code) !== PREVIEW_RUNTIME_HASHES[manifest.executionVersion] ||
      !sameAddress(target, contracts.factory) || !nonzeroAddress(funder))
    throw new VaultWiringError("Vault preview binding mismatch.");

  const token = new Contract(settlementToken, INDEX_ERC20_ABI, provider);
  const [balance, allowance] = await Promise.all([
    token.balanceOf(funder, at), token.allowance(funder, manifest.preview, at),
  ]);
  if (typeof balance !== "bigint" || balance < 2n * launchCap || allowance !== 2n * launchCap)
    throw new VaultWiringError("Vault preview funding is unavailable.");
}
