import { buildDemoChain } from "../demo";
import type { Snapshot } from "../core";

/** Versioned sample data, independent of the clock, wallets, deployments and RPC. */
export const PREVIEW_DATA_VERSION = "fusion-preview-1";
export const PREVIEW_TIME = Date.UTC(2026, 11, 1, 12) / 1000;

function buildFixture(): Snapshot {
  const chain = buildDemoChain(PREVIEW_TIME);
  return {
    mode: "demo", now: PREVIEW_TIME, factory: chain.factory,
    // Curated fixtures have stable identities and holdings. The demo's randomly
    // sorted long tail is useful locally but is not a cross-browser fixture.
    assets: chain.assets,
    indexes: chain.indexes.filter(index => index.nameKey !== undefined),
    user: null,
    dividendsLive: true, routerReady: true,
  };
}

const fixture = buildFixture();

/** Each consumer owns its copy; mutations cannot change the next preview load. */
export function previewSnapshot(): Snapshot {
  return structuredClone(fixture);
}
