import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAddress, ZeroAddress } from "ethers";
import venueConfig from "../../../../config/venue.json";
import type { Address, DeploymentManifest } from "../types";
import { parseIndexDeployment, type IndexDeployment } from "../../index/types";

export const selectedVenue = venueConfig.venue as "clanker" | "bankr";

/** Dispatch only on the explicit issuance model; native launch APIs remain legacy-only. */
export async function loadApplicationDeployment(): Promise<DeploymentManifest | IndexDeployment> {
  const raw: unknown = JSON.parse(await readFile(path.join(process.cwd(), "config", "deployment.json"), "utf8"));
  if (raw && typeof raw === "object" && "issuanceModel" in raw) {
    if (raw.issuanceModel !== "deposit") throw new Error("Unsupported issuance model.");
    return parseIndexDeployment(raw);
  }
  return loadDeployment();
}

/** Only the operator-owned fixed file is read. No HTTP input selects a path or RPC. */
export async function loadDeployment(): Promise<DeploymentManifest> {
  let value: DeploymentManifest;
  try {
    value = JSON.parse(await readFile(path.join(process.cwd(), "config", "deployment.json"), "utf8"));
  } catch {
    throw new Error("Deployment is not configured. Import a confirmed deployment into frontend/config/deployment.json.");
  }
  if ("issuanceModel" in value) throw new Error("Native launch endpoints do not support deposit-driven portfolios.");
  if (value.venue !== selectedVenue) throw new Error("Deployment venue does not match this package.");
  if (![8453, 31337].includes(value.chainId)) throw new Error("Only Base and local development deployments are supported.");
  const address = (input: unknown): Address => {
    if (typeof input !== "string") throw new Error("Deployment address is missing.");
    const result = getAddress(input) as Address;
    if (result === ZeroAddress) throw new Error("Deployment contains placeholder addresses.");
    return result;
  };
  if (!/^\d+$/.test(value.maxSupply) || BigInt(value.maxSupply) === 0n) throw new Error("Invalid fixed share supply.");
  const deploymentBlock = value.deploymentBlock ?? value.receipts?.reduce((n, receipt) => Math.min(n, receipt.blockNumber), Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock! < 0 || deploymentBlock === Number.MAX_SAFE_INTEGER) {
    throw new Error("A confirmed deploymentBlock is required for factory discovery.");
  }
  const contracts = Object.fromEntries(["factory", "implementation", "adapter", "executor", "guard", "inventory"].map(key =>
    [key, address(value.contracts?.[key as keyof DeploymentManifest["contracts"]])])) as DeploymentManifest["contracts"];
  const native: Record<string, string> = {};
  for (const key of ["factory", "hook", "ledger", "settings", "registry", "poolManager", "manager", "buyAdapter", "feeEscrow", "escrow"]) {
    if (value.native?.[key]) native[key] = address(value.native[key]);
  }
  if (value.executionVersion !== undefined && value.executionVersion !== 2) throw new Error("Unsupported execution version.");
  return {
    ...(value.executionVersion === 2 && { executionVersion: 2 as const }),
    schemaVersion: 1, venue: selectedVenue, chainId: value.chainId, contracts,
    settlementToken: address(value.settlementToken), maxSupply: value.maxSupply, deploymentBlock,
    ...(value.usdtRouter !== undefined && { usdtRouter: address(value.usdtRouter) }),
    ...(value.quickBuyRouter !== undefined && { quickBuyRouter: address(value.quickBuyRouter) }),
    native, allowedHooks: value.allowedHooks?.map(address), referenceFee: value.referenceFee,
    launchpadId: value.launchpadId, assets: value.assets ?? [],
  };
}

export function configuredRpc(): string {
  const rpc = process.env.BASE_RPC_URL;
  if (!rpc) throw new Error("BASE_RPC_URL is not configured on the server.");
  const parsed = new URL(rpc);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Unsupported RPC protocol.");
  return rpc;
}
