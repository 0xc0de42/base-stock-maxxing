import { isHexString, ZeroAddress, ZeroHash } from "ethers";
import { asAddress } from "./readAddress";
import type { Address, ExecutionRoute } from "./types";
import { parseExecutionRoute } from "./executionRoutes";

interface IndexDeploymentBase {
  schemaVersion: 1;
  chainId: 31337 | 8453;
  settlementToken: Address;
  deploymentBlock: number;
  contracts: { factory: Address; implementation: Address; executor: Address };
  assets?: Array<{ address: Address; label?: string; route?: ExecutionRoute }>;
}
type PreviousIndexDeployment = IndexDeploymentBase & { issuanceModel: "deposit"; executionVersion: 2 };
type LocalVault = IndexDeploymentBase & { issuanceModel: "clanker-vault"; chainId: 31337 };
/** Launches under the indexed route policy are simulated by the preview, so one never comes without the other. */
interface IndexedPolicy { routePolicyVersion: 1; preview: Address }
interface FixedRoutes { routePolicyVersion?: undefined; preview?: undefined }
type VaultDeployment = LocalVault & { executionVersion: 5 } & (IndexedPolicy | FixedRoutes);
interface VaultHistory {
  previousIndexDeployment?: PreviousIndexDeployment;
  previousVaultDeployments?: VaultDeployment[];
}
export type StrategyDeployment = LocalVault & VaultHistory & IndexedPolicy & {
  executionVersion: 6;
  routeConfigHash: string;
};
export type IndexDeployment = PreviousIndexDeployment | (VaultDeployment & VaultHistory) | StrategyDeployment;
export type IndexedVaultDeployment = Extract<IndexDeployment, IndexedPolicy>;
/** The deployment, when it uses the indexed route policy. Its preview, nesting and ordered trades can be proven, so its
 * quotes are bound to that proof, checked again before signing and compared with their receipts. */
export function indexedVault(manifest: IndexDeployment): IndexedVaultDeployment | undefined {
  return manifest.executionVersion !== 2 && manifest.routePolicyVersion === 1 ? manifest : undefined;
}
const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid index deployment.");
  return v as Record<string, unknown>;
};
const address = (v: unknown): Address => {
  if (!isHexString(v, 20)) throw new Error("Missing deployment address.");
  const a = asAddress(v);
  if (a === ZeroAddress) throw new Error("Placeholder deployment address.");
  return a;
};
export function parseIndexDeployment(value: unknown): IndexDeployment {
  const v = record(value), c = record(v.contracts);
  const legacy = v.issuanceModel === "deposit" && v.executionVersion === 2;
  const vault = v.issuanceModel === "clanker-vault" && (v.executionVersion === 5 || v.executionVersion === 6) && v.chainId === 31337;
  if ((!legacy && !vault) || v.schemaVersion !== 1 ||
      (v.chainId !== 31337 && v.chainId !== 8453) || typeof v.deploymentBlock !== "number" ||
      !Number.isSafeInteger(v.deploymentBlock) || v.deploymentBlock < 0) throw new Error("Unsupported index deployment.");
  const assets = v.assets === undefined ? undefined : (() => {
    if (!Array.isArray(v.assets) || (vault && v.assets.length > 100)) throw new Error("Invalid asset list.");
    return v.assets.map(item => { const a = record(item); return { address: address(a.address),
      ...(typeof a.label === "string" ? { label: a.label } : {}), ...(a.route ? { route: parseExecutionRoute(a.route) } : {}) }; });
  })();
  const settlementToken = address(v.settlementToken);
  if (settlementToken.toLowerCase() !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") throw new Error("Index funding requires canonical Base USDC.");
  if (v.executionVersion !== 6 && v.routeConfigHash !== undefined)
    throw new Error("Strategy routes require execution version 6.");
  if (v.preview !== undefined && (!vault || v.routePolicyVersion !== 1))
    throw new Error("A basket preview requires the local indexed vault factory.");
  const common = { schemaVersion: 1 as const, settlementToken, deploymentBlock: v.deploymentBlock,
    contracts: { factory: address(c.factory), implementation: address(c.implementation), executor: address(c.executor) }, assets };
  if (legacy) {
    if (v.routePolicyVersion !== undefined || v.previousIndexDeployment !== undefined ||
        v.previousVaultDeployment !== undefined || v.previousVaultDeployments !== undefined)
      throw new Error("Unsupported deposit deployment history or policy.");
    return { ...common, chainId: v.chainId, issuanceModel: "deposit", executionVersion: 2 };
  }
  if (v.routePolicyVersion !== undefined && v.routePolicyVersion !== 1) throw new Error("Unknown route policy.");
  let previousIndexDeployment: PreviousIndexDeployment | undefined;
  if (v.previousIndexDeployment !== undefined) {
    const candidate = record(v.previousIndexDeployment);
    if (candidate.issuanceModel !== "deposit" || candidate.executionVersion !== 2) throw new Error("Invalid previous index deployment.");
    const previous = parseIndexDeployment(candidate);
    if (previous.executionVersion !== 2 || previous.chainId !== 31337 || previous.contracts.factory === common.contracts.factory)
      throw new Error("Previous index deployment must belong to this chain and a distinct factory.");
    previousIndexDeployment = previous;
  }
  if (v.previousVaultDeployment !== undefined && v.previousVaultDeployments !== undefined)
    throw new Error("Ambiguous vault history.");
  const history: unknown = v.previousVaultDeployments === undefined
    ? v.previousVaultDeployment === undefined ? [] : [v.previousVaultDeployment]
    : v.previousVaultDeployments;
  if (!Array.isArray(history) || history.length > 6) throw new Error("Invalid vault history.");
  const factories = new Set([common.contracts.factory, previousIndexDeployment?.contracts.factory]);
  const previousVaultDeployments = history.map((value: unknown) => {
    const candidate = record(value);
    if (candidate.executionVersion !== 5 || candidate.previousIndexDeployment !== undefined ||
        candidate.previousVaultDeployment !== undefined || candidate.previousVaultDeployments !== undefined)
      throw new Error("Invalid previous vault deployment.");
    const earlier = parseIndexDeployment(candidate);
    if (earlier.executionVersion !== 5 || factories.has(earlier.contracts.factory))
      throw new Error("Expected a distinct earlier vault factory.");
    factories.add(earlier.contracts.factory);
    return earlier;
  });
  const local = { ...common, chainId: 31337 as const, issuanceModel: "clanker-vault" as const,
    ...(previousIndexDeployment && { previousIndexDeployment }),
    ...(previousVaultDeployments.length && { previousVaultDeployments }) };
  if (v.executionVersion === 6) {
    if (v.routePolicyVersion !== 1 || !isHexString(v.routeConfigHash, 32) || v.routeConfigHash === ZeroHash)
      throw new Error("A strategy deployment requires the indexed policy and route configuration hash.");
    return { ...local, executionVersion: 6, routePolicyVersion: 1, preview: address(v.preview),
      routeConfigHash: v.routeConfigHash.toLowerCase() };
  }
  return v.routePolicyVersion === 1
    ? { ...local, executionVersion: 5, routePolicyVersion: 1, preview: address(v.preview) }
    : { ...local, executionVersion: 5 };
}
