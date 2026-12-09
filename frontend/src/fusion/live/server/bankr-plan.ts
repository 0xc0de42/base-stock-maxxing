import type { AbstractProvider } from "ethers";
import type { DeploymentManifest } from "../types";
import { parseBankrPrepareRequest } from "../venues/bankr-protocol";
import { plan } from "./bankr/bankr-planner.cjs";

/** Read-only preparation. The manifest is server configuration, never request data. */
export async function prepareBankrLaunch(provider: AbstractProvider, manifest: DeploymentManifest, raw: unknown) {
  const input = parseBankrPrepareRequest(raw, manifest);
  if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) throw new Error("Bankr RPC chain differs from configured deployment");
  const result = await plan(input, provider);
  const addresses = result.addresses as Record<string, string> | undefined;
  if (!addresses || addresses.adapter.toLowerCase() !== manifest.contracts.adapter.toLowerCase()
    || addresses.quote.toLowerCase() !== manifest.settlementToken.toLowerCase()) throw new Error("Bankr native deployment bindings changed");
  return result;
}
