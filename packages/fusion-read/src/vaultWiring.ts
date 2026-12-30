import { Contract, isHexString, keccak256, ZeroAddress, type AbstractProvider } from "ethers";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "./indexAbi";
import type { IndexedVaultDeployment } from "./indexDeployment";
import { sameAddress } from "./readAddress";

const launchCap = 5_000_000n;
// keccak256(deployedBytecode) of the local preview contracts, solc 0.8.39, Cancun, via IR, 200 runs.
// A preview keeps its bindings in storage, so its runtime is identical across factories.
// The expanded pool library changes the embedded Solidity source metadata.
// Existing deployments retain the preview built with the original 14-stock library.
const previewRuntimeHashes = new Set([
  "0xbf21a0c8537d36c013eaa06bee39a0d4dd6a042e0d0c29e2382dc584241c30e1",
  "0x67aa5e94061f37077d5390a8a0d45c8ff9f67e554b9a6a03ca58baa625eae1e3",
  "0x67e687985f76cfa1af14513e2cc72a3d9d3c1dbc0737c5cfe79cd816e2a9e0dd",
]);
export function approvedPreviewHash(hash: string): boolean {
  return previewRuntimeHashes.has(hash);
}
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
export class VaultWiringError extends Error {
  readonly code = "VAULT_WIRING_MISMATCH";
}

function nonzeroAddress(value: unknown): value is string {
  return isHexString(value, 20) && value !== ZeroAddress;
}

/** Every address, limit and funding that a launch relies on, read at one block.
 * The caller rechecks its block hash after all number-tagged contract reads. */
export async function verifyVaultWiring(provider: AbstractProvider, manifest: IndexedVaultDeployment,
  blockNumber: number, expectedPreviewHash?: string): Promise<void> {
  if (manifest.routePolicyVersion === undefined || manifest.chainId !== 31337 ||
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
  if (!isHexString(code, true) || !approvedPreviewHash(keccak256(code)) ||
      (expectedPreviewHash !== undefined && keccak256(code) !== expectedPreviewHash) ||
      !sameAddress(target, contracts.factory) || !nonzeroAddress(funder))
    throw new VaultWiringError("Vault preview binding mismatch.");

  const token = new Contract(settlementToken, INDEX_ERC20_ABI, provider);
  const [balance, allowance] = await Promise.all([
    token.balanceOf(funder, at), token.allowance(funder, manifest.preview, at),
  ]);
  if (typeof balance !== "bigint" || balance < 2n * launchCap || allowance !== 2n * launchCap)
    throw new VaultWiringError("Vault preview funding is unavailable.");
}
