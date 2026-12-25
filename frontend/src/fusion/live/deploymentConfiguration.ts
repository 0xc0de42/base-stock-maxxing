/** Checks a native deployment. The server checks its files with it, and the page checks the server's answer. */
import { getAddress, ZeroAddress } from "ethers";
import { ANVIL_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "../../config/constants";
import { parseIndexDeployment, type IndexDeployment } from "../index/types";
import type { Address, DeploymentConfiguration, DeploymentManifest, Venue } from "./types";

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
