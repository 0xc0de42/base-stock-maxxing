import { browserPage } from "../../helpers/browser-runtime.cts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "@playwright/test";
import { JsonRpcProvider, type JsonRpcSigner } from "ethers";
import { readFixtureConfig } from "./config.mts";
import pin from "../../../contracts/config/base-fork.json" with { type: "json" };

import type {
  Venue,
  VenueContext,
  LaunchDraft,
  VenueAdapter,
} from "../../../frontend/src/fusion/live/types.ts";
import type { FixtureManifest } from "./config.mts";
type LiveLibrary = typeof import("../../helpers/live-library.cts");
export interface ForkContext {
  origin: URL;
  dir: string;
  manifest: FixtureManifest;
  deployments: FixtureManifest[];
  rpc: JsonRpcProvider;
  app: JsonRpcProvider;
  result: Record<string, unknown> & {
    status: string;
    transactions: unknown[];
    prepareRequests?: { status: unknown; venue: string; error?: unknown }[];
  };
  lib: LiveLibrary;
  signer(index?: string | number): Promise<JsonRpcSigner>;
  backend(
    index?: string | number,
    venue?: Venue,
  ): InstanceType<LiveLibrary["LiveBackend"]>;
  page(): Promise<Page>;
}
const frontend = fileURLToPath(new URL("../../../frontend/", import.meta.url));
const require = createRequire(import.meta.url);
const json = (value: unknown) =>
  JSON.stringify(
    value,
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  );

export async function loadLiveLibrary() {
  const { outputFiles } = await build({
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
    stdin: {
      resolveDir: frontend,
      contents: [
        "backend",
        "originalLaunch",
        "launchReceipt",
        "units",
        "valuation",
        "venues/clanker",
        "venues/bankr",
        "quickBuy",
        "demoPopulation",
      ]
        .map((name) => 'export * from "./src/fusion/live/' + name + '";')
        .join("\n"),
    },
  });
  const mod = { exports: {} as LiveLibrary };
  Function(
    "require",
    "module",
    "exports",
    outputFiles[0].text,
  )(require, mod, mod.exports);
  return mod.exports;
}

export function forkVenueAdapter(
  lib: LiveLibrary,
  id: Venue,
  origin: URL,
): VenueAdapter {
  const adapter = id === "bankr" ? lib.bankrVenue : lib.clankerVenue;
  return {
    ...adapter,
    async prepareLaunch(context: VenueContext, draft: LaunchDraft) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await adapter.prepareLaunch(
            context,
            draft,
            new URL(`/api/${id}/prepare`, origin).href,
          );
        } catch (error) {
          if (
            attempt >= 4 ||
            !(
              error &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "CLANKER_LIMIT"
            )
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 60000));
        }
      }
    },
  };
}

function local(value: string | URL | undefined) {
  assert(value, "Set an explicit local QA URL");
  const u = new URL(value);
  assert(
    u.protocol === "http:" &&
      u.hostname === "127.0.0.1" &&
      u.href === u.origin + "/",
    "Select a bare local QA origin",
  );
  return u;
}

/** A disposable fixture is restored even if a case fails. Keep exclusive access during the run. */
export async function forkCase(
  id: string,
  action: string,
  expected: string,
  run: (qa: ForkContext) => Promise<unknown>,
) {
  const origin = local(process.env.FRONTEND_URL);
  const walletUrl = local(process.env.LOCAL_BASE_RPC_URL);
  const dir = path.resolve(
    process.env.EVIDENCE_DIR || path.join("test-results", id),
  );
  await mkdir(dir, { recursive: true });
  const rpc = new JsonRpcProvider(walletUrl.href, undefined, {
    cacheTimeout: -1,
    pollingInterval: 150,
  });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
    cacheTimeout: -1,
  });
  const result: ForkContext["result"] = {
    id,
    action,
    expected,
    status: "failed",
    transactions: [],
    revision: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: frontend,
      encoding: "utf8",
    }).trim(),
  };
  let snapshot: unknown, browser: Browser | undefined;
  try {
    const { configured, manifest, deployments, localWalletRpc } =
      await readFixtureConfig(origin);
    Object.assign(result, {
      venue: manifest.venue,
      factory: manifest.contracts.factory,
    });
    assert(
      configured &&
        manifest.chainId === pin.chainId &&
        local(localWalletRpc).href === walletUrl.href,
    );
    assert.equal((await rpc.getNetwork()).chainId, BigInt(pin.chainId));
    assert.equal(
      (await rpc.send("anvil_nodeInfo", [])).forkConfig?.forkBlockNumber,
      Number(process.env.QA_FORK_BLOCK_NUMBER || pin.blockNumber),
    );
    assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
    const anchor = await rpc.getBlock(manifest.deploymentBlock);
    assert(
      anchor?.hash && (await app.getBlock(anchor.number))?.hash === anchor.hash,
    );
    const tip = await rpc.getBlock("latest");
    assert(tip?.hash && (await app.getBlock(tip.number))?.hash === tip.hash);
    const evidenceFixture = (result.fixture = {
      number: tip.number,
      hash: tip.hash,
      upstreamHash: pin.blockHash,
      deploymentHash: anchor.hash,
    });
    snapshot = await rpc.send("evm_snapshot", []);
    await rpc.send("evm_setNextBlockTimestamp", [tip.timestamp + 1]);
    await rpc.send("evm_mine", []);
    const lib = await loadLiveLibrary();
    const signer = (i?: string | number) => rpc.getSigner(i);
    const backend = (i?: string | number, id = manifest.venue) => {
      const deployment = deployments.find((d) => d.venue === id);
      assert(deployment, "Missing QA deployment for " + id);
      return new lib.LiveBackend(
        deployment,
        rpc,
        () => signer(i),
        forkVenueAdapter(lib, id, origin),
        deployments,
      );
    };
    async function page() {
      browser ??= await chromium.launch();
      const context = await browser.newContext();
      const tab = await browserPage(context.newPage());
      tab.setDefaultTimeout(60000);
      return tab;
    }
    await run({
      origin,
      dir,
      manifest,
      deployments,
      rpc,
      app,
      result,
      lib,
      signer,
      backend,
      page,
    });
    if (result.status !== "blocked") result.status = "passed";
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    try {
      if (browser) await browser.close();
      if (snapshot)
        assert.equal(await rpc.send("evm_revert", [snapshot]), true);
    } finally {
      await writeFile(path.join(dir, "result.json"), json(result) + "\n");
      rpc.destroy();
      app.destroy();
    }
  }
}
