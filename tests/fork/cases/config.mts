import assert from "node:assert/strict";
import { validateManifest } from "../../../frontend/src/fusion/live/deploymentConfiguration.ts";
import type { DeploymentManifest } from "../../../frontend/src/fusion/live/types.ts";
export type FixtureManifest = DeploymentManifest & { deploymentBlock: number };
export function fixtureManifest(raw: unknown): FixtureManifest {
  // The production validator checks the raw manifest's addresses, chain and shape.
  const parsed = validateManifest(raw as DeploymentManifest);
  assert(typeof parsed.deploymentBlock === "number");
  return { ...parsed, deploymentBlock: parsed.deploymentBlock };
}
export async function readFixtureConfig(
  origin: string | URL | undefined,
  venue = process.env.QA_VENUE,
) {
  assert(origin, "Set FRONTEND_URL");
  const response = await fetch(new URL("/api/config", origin));
  assert(response.ok, "QA frontend configuration request failed");
  const raw: unknown = await response.json();
  assert(
    raw &&
      typeof raw === "object" &&
      "configured" in raw &&
      raw.configured &&
      "manifest" in raw,
    "Configure the QA frontend",
  );
  const selected = fixtureManifest(raw.manifest);
  const manifests =
    "deployments" in raw && raw.deployments
      ? raw.deployments
      : { [selected.venue]: raw.manifest };
  assert(manifests && typeof manifests === "object");
  const deployments = Object.values(manifests).map(fixtureManifest);
  const manifest = deployments.find(
    (item) => item.venue === (venue || selected.venue),
  );
  assert(manifest, "Configure the selected native venue in the QA frontend");
  assert(
    "localWalletRpc" in raw && typeof raw.localWalletRpc === "string",
    "Configure the QA wallet RPC",
  );
  return {
    configured: true,
    manifest,
    deployments,
    localWalletRpc: raw.localWalletRpc,
  };
}
