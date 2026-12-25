import { ok } from "@fusion/catalog-contracts";
import { readDeploymentFiles } from "../../../../../packages/fusion-read/src/deploymentFiles";
import { ANVIL_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "../../../config/constants";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { parseIndexDeployment, type IndexDeployment } from "../../index/types";
import { getAddress, ZeroAddress } from "ethers";
import type { Address, DeploymentConfiguration, DeploymentManifest, Venue } from "../types";

// Legacy consumers use this only as a default. Runtime selection uses the deployment map.
export const selectedVenue: Venue = "clanker";
const VENUES: Venue[] = ["clanker"];
const address = (input: unknown): Address => {
  if (typeof input !== "string") throw new Error("Deployment address is missing.");
  const result = getAddress(input) as Address;
  if (result === ZeroAddress) throw new Error("Deployment contains placeholder addresses.");
  return result;
};

export function validateManifest(value: DeploymentManifest): DeploymentManifest {
  if (!value || !VENUES.includes(value.venue)) throw new Error("Deployment venue must be clanker.");
  if (!SUPPORTED_CHAIN_IDS.includes(value.chainId))
    throw new Error("Only Base and local development deployments are supported.");
  if (typeof value.maxSupply !== "string" || !/^\d+$/.test(value.maxSupply) || BigInt(value.maxSupply) === 0n)
    throw new Error("Invalid fixed share supply.");
  const deploymentBlock =
    value.deploymentBlock ??
    value.receipts?.reduce((n, receipt) => Math.min(n, receipt.blockNumber), Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock! < 0 || deploymentBlock === Number.MAX_SAFE_INTEGER)
    throw new Error("A confirmed deploymentBlock is required for factory discovery.");
  const contracts = Object.fromEntries(
    ["factory", "implementation", "adapter", "executor", "guard", "inventory"].map((key) => [
      key,
      address(value.contracts?.[key as keyof DeploymentManifest["contracts"]]),
    ]),
  ) as DeploymentManifest["contracts"];
  const native: Record<string, string> = {};
  for (const key of ["factory", "hook", "poolManager", "manager", "buyAdapter", "feeEscrow", "escrow"]) {
    if (value.native?.[key]) native[key] = address(value.native[key]);
  }
  if (value.executionEnabled !== undefined && typeof value.executionEnabled !== "boolean")
    throw new Error("executionEnabled must be boolean.");
  if (value.executionVersion !== undefined && value.executionVersion !== 2)
    throw new Error("Unsupported execution version.");
  const assets = (value.assets ?? []).map((asset) => ({
    address: address(asset.address),
    label: typeof asset.label === "string" ? asset.label.slice(0, 128) : undefined,
    exactTransferReviewed: asset.exactTransferReviewed === true,
    assetClass:
      asset.assetClass === "stock"
        ? ("stock" as const)
        : asset.assetClass === "crypto"
          ? ("crypto" as const)
          : undefined,
    issuer: typeof asset.issuer === "string" ? asset.issuer.slice(0, 256) : undefined,
    routes: asset.routes?.map((pool) => {
      if (
        !Number.isSafeInteger(pool.fee) ||
        pool.fee < 0 ||
        pool.fee > 0xffffff ||
        !Number.isSafeInteger(pool.tickSpacing) ||
        pool.tickSpacing <= 0 ||
        pool.tickSpacing > 32767
      )
        throw new Error("Invalid configured pool parameters.");
      return {
        currency0: pool.currency0 === ZeroAddress ? (ZeroAddress as Address) : address(pool.currency0),
        currency1: address(pool.currency1),
        hooks: pool.hooks === ZeroAddress ? (ZeroAddress as Address) : address(pool.hooks),
        fee: pool.fee,
        tickSpacing: pool.tickSpacing,
      };
    }),
  }));
  return {
    ...(value.executionVersion === 2 && { executionVersion: 2 as const }),
    schemaVersion: 1,
    venue: value.venue,
    chainId: value.chainId,
    contracts,
    executionEnabled:
      value.executionEnabled === true || (value.chainId === ANVIL_CHAIN_ID && value.executionEnabled !== false),
    settlementToken: address(value.settlementToken),
    maxSupply: value.maxSupply,
    deploymentBlock,
    ...(value.usdtRouter !== undefined && { usdtRouter: address(value.usdtRouter) }),
    ...(value.quickBuyRouter !== undefined && { quickBuyRouter: address(value.quickBuyRouter) }),
    native,
    allowedHooks: value.allowedHooks?.map(address),
    referenceFee: value.referenceFee,
    assets,
  };
}

export function validateConfiguration(value: DeploymentConfiguration | DeploymentManifest): DeploymentConfiguration {
  const bundle =
    "deployments" in value
      ? value
      : {
          schemaVersion: 2 as const,
          defaultVenue: value.venue,
          deployments: { [value.venue]: value },
          indexDeployment: (value as DeploymentManifest & { indexDeployment?: IndexDeployment }).indexDeployment,
        };
  if (
    bundle.schemaVersion !== 2 ||
    !bundle.deployments ||
    Object.keys(bundle.deployments).some((key) => !VENUES.includes(key as Venue)) ||
    !VENUES.includes(bundle.defaultVenue)
  )
    throw new Error("Invalid deployment configuration.");
  const deployments: DeploymentConfiguration["deployments"] = {};
  for (const venue of VENUES) {
    if (!bundle.deployments[venue]) continue;
    const manifest = validateManifest(bundle.deployments[venue]!);
    if (manifest.venue !== venue) throw new Error("Deployment map key does not match its venue.");
    deployments[venue] = manifest;
  }
  const entries = Object.values(deployments);
  if (!entries.length || !deployments[bundle.defaultVenue]) throw new Error("The default launchpad is not configured.");
  if (
    new Set(entries.map((m) => m.chainId)).size !== 1 ||
    new Set(entries.map((m) => m.settlementToken.toLowerCase())).size !== 1
  )
    throw new Error("Combined deployments must share one chain and settlement token.");
  if (new Set(entries.map((m) => m.contracts.factory.toLowerCase())).size !== entries.length)
    throw new Error("Each launchpad must have its own Fusion factory.");
  const indexDeployment = bundle.indexDeployment ? parseIndexDeployment(bundle.indexDeployment) : undefined;
  if (
    indexDeployment &&
    (indexDeployment.chainId !== entries[0].chainId ||
      indexDeployment.settlementToken.toLowerCase() !== entries[0].settlementToken.toLowerCase() ||
      entries.some((m) => m.contracts.factory.toLowerCase() === indexDeployment.contracts.factory.toLowerCase()))
  )
    throw new Error("Index and legacy deployments must share a chain and settlement token with distinct factories.");
  return {
    schemaVersion: 2,
    defaultVenue: bundle.defaultVenue,
    deployments,
    ...(indexDeployment && { indexDeployment }),
  };
}

/**
 * Reads and checks the local app's deployment files. The active file can select an index, a single native venue, or a
 * native bundle. The companion adds an index to a native deployment.
 */
export async function readApplicationConfiguration(
  file: string | undefined,
  companion: string | undefined,
): Promise<DeploymentConfiguration | IndexDeployment> {
  const loaded = await readDeploymentFiles(file, companion);
  if (loaded.kind === "error") throw new Error(loaded.error.message);
  const value = loaded.value;
  if ("issuanceModel" in value) {
    if (value.issuanceModel !== "deposit" && value.issuanceModel !== "clanker-vault")
      throw new Error("Unsupported issuance model.");
    return parseIndexDeployment(value);
  }
  // The legacy validator takes the decoded type but checks the input at runtime.
  return validateConfiguration(value as DeploymentConfiguration | DeploymentManifest);
}

/** The loaded settings. Refused settings throw, and only a refused `RPC_URL` is named to the caller. */
export function serverSettings(settings: FrontendEnvSource = frontendEnv): FrontendEnv {
  const loaded = settings();
  if (loaded.kind === "ok") return loaded.value;
  switch (loaded.error.code) {
    case "RPC_URL_MISSING":
      throw new Error("RPC_URL is not configured on the server.");
    case "RPC_URL_INVALID":
      throw new Error("Unsupported RPC protocol.");
    case "LEGACY_RPC_VARIABLE":
    case "INVALID_SETTING":
      throw new Error("Runtime unavailable");
  }
}

/** The deployment this process serves: from the gateway on a split deployment, from files in the local app. */
export async function loadApplicationConfiguration(
  config: FrontendEnv,
): Promise<DeploymentConfiguration | IndexDeployment> {
  if (config.APP_ENV !== undefined) {
    const { remoteRuntime } = await import("../../catalog/service.js");
    return (await remoteRuntime(() => ok(config))).manifest;
  }
  return readApplicationConfiguration(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
}
export async function loadApplicationDeployment(config: FrontendEnv): Promise<DeploymentManifest | IndexDeployment> {
  const result = await loadApplicationConfiguration(config);
  return "issuanceModel" in result ? result : result.deployments[result.defaultVenue]!;
}

/** The native deployment of a configuration, for the default venue unless one is named. */
export function nativeDeployment(
  configuration: DeploymentConfiguration | IndexDeployment,
  venue?: Venue,
): DeploymentManifest {
  if ("issuanceModel" in configuration)
    throw new Error("Native launch endpoints do not support deposit-driven portfolios.");
  const manifest = configuration.deployments[venue ?? configuration.defaultVenue];
  if (!manifest) throw new Error(`Deployment is not configured for ${venue}.`);
  return manifest;
}
export async function loadDeployment(config: FrontendEnv, venue?: Venue): Promise<DeploymentManifest> {
  return nativeDeployment(await loadApplicationConfiguration(config), venue);
}

/** The local app's own fork. A split deployment has none, because its backend reads the chain. */
export function configuredRpc(config: FrontendEnv): string {
  if (config.APP_ENV !== undefined) throw new Error("RPC_URL is not configured on the server.");
  return config.RPC_URL;
}
