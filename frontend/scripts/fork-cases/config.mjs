import assert from "node:assert/strict";

export async function readFixtureConfig(origin, venue = process.env.QA_VENUE) {
  const response = await fetch(new URL("/api/config", origin));
  assert(response.ok, "QA frontend configuration request failed");
  const config = await response.json();
  assert(config.configured && config.manifest, config.message || "Configure the QA frontend");
  const manifests = config.deployments || { [config.manifest.venue]: config.manifest };
  const manifest = manifests[venue || config.manifest.venue];
  assert(manifest && ["clanker", "bankr"].includes(manifest.venue), "Configure the selected native venue in the QA frontend");
  return { ...config, manifest, deployments: Object.values(manifests) };
}
