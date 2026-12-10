#!/usr/bin/env node
import { defaultForm } from "../../frontend/src/fusion/core.ts";
import type {
  VenueAdapter,
  Address,
} from "../../frontend/src/fusion/live/types.ts";
import { present } from "../lib/values.cts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { buildSync } from "esbuild";
import { Contract, JsonRpcProvider, getAddress } from "ethers";
import factoryAbi from "../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import { PathLike } from "fs";
import { FileHandle } from "fs/promises";

const { values: options } = parseArgs({
  options: {
    mint: { type: "boolean" },
    batch: { type: "string" },
    "metadata-uri": { type: "string" },
    help: { type: "boolean" },
  },
});
if (options.help) {
  console.log(`Preview: npm run mint:ranked
Freeze the ranking: npm run mint:ranked -- --batch ./my-batch
Mint or resume: npm run mint:ranked -- --batch ./my-batch --mint --metadata-uri https://example.org/metadata/{symbol}.json

Uses the local Clanker preview (FRONTEND_URL, default http://127.0.0.1:3176)
and unlocked Anvil account 2 (ANVIL_ACCOUNT_INDEX). Fund it with the listed
backing tokens, USDC for ten 10-USDC reserve purchases, and ETH for gas.
Each basket targets approximately 0.1 USDC of initial backing. Each V5
portfolio uses a 2% buy and sell tax and in-kind backing. The metadata URL may
contain {symbol}, expanded separately for each portfolio. Reuse the same batch
directory to resume. Its ranking and confirmed launches are kept on disk.`);
  process.exit(0);
}

const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3176");
function localUrl(url: URL) {
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.protocol !== "http:"
  ) {
    throw new Error("Use a loopback HTTP endpoint for this local fork script.");
  }
  return url;
}
localUrl(origin);
async function readApi(resource: string | URL) {
  const response = await fetch(new URL(resource, origin), {
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw new Error(resource + " returned HTTP " + response.status);
  return response.json();
}
async function readJson(file: PathLike | FileHandle) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return null;
    throw error;
  }
}
function baskets(ranked: { token: string }[]) {
  if (
    ranked.length !== 10 ||
    new Set(ranked.map((row: { token: string }) => getAddress(row.token)))
      .size !== 10
  ) {
    throw new Error(
      "The trending feed must supply ten distinct token addresses.",
    );
  }
  return Array.from({ length: 10 }, (_, i) => {
    const start = i < 5 ? 0 : 5;
    const weights = [30, 25, 20, 15, 10];
    return {
      name: `Trending ${start + 1}–${start + 5} Mix ${(i % 5) + 1}`,
      symbol: `TREND${i + 1}`,
      picks: ranked.slice(start, start + 5).map(({ token }, j) => ({
        asset: getAddress(token) as `0x${string}`,
        weight: String(weights[(j - (i % 5) + 5) % 5]),
      })),
    };
  });
}

// Use the same eligibility, pricing, bounded approvals and receipt checks as the UI.
function launchLibrary() {
  const root = fileURLToPath(new URL("../../frontend/", import.meta.url));
  const compiled = buildSync({
    platform: "node",
    format: "cjs",
    bundle: true,
    write: false,
    external: ["ethers"],
    stdin: {
      resolveDir: root,
      contents: [
        "originalLaunch",
        "backend",
        "launchReceipt",
        "venues/clanker",
        "venues/clanker-launch-hints",
      ]
        .map((name) => `export * from "./src/fusion/live/${name}";`)
        .join("\n"),
    },
  });
  const module = {
    exports:
      {} as typeof import("../../frontend/src/fusion/live/originalLaunch.ts") &
        typeof import("../../frontend/src/fusion/live/backend.ts") &
        typeof import("../../frontend/src/fusion/live/launchReceipt.ts") &
        typeof import("../../frontend/src/fusion/live/venues/clanker.ts") &
        typeof import("../../frontend/src/fusion/live/venues/clanker-launch-hints.ts"),
  };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  return module.exports;
}
async function run() {
  if (
    options.mint &&
    (!options.batch ||
      !/^(https|ipfs):\/\/[^\s]+$/.test(options["metadata-uri"] ?? ""))
  ) {
    throw new Error(
      "--mint needs --batch DIRECTORY and --metadata-uri with a finalized HTTPS or IPFS URI.",
    );
  }
  const { configured, manifest, localWalletRpc } = await readApi("/api/config");
  if (
    !configured ||
    manifest.venue !== "clanker" ||
    manifest.chainId !== 31337 ||
    !localWalletRpc
  )
    throw new Error("Select a configured local Clanker fork.");
  const rpc = new JsonRpcProvider(
    localUrl(new URL(localWalletRpc)).href,
    undefined,
    { cacheTimeout: -1, pollingInterval: 150 },
  );
  try {
    if ((await rpc.getNetwork()).chainId !== 31337n)
      throw new Error("Wallet RPC chain differs from the preview.");
    await rpc.send("anvil_nodeInfo", []);
    const index = Number(process.env.ANVIL_ACCOUNT_INDEX ?? 2);
    if (!Number.isSafeInteger(index) || index < 0)
      throw new Error("Invalid unlocked account index.");
    const signer = await rpc.getSigner(index);
    const anchor = await rpc.getBlock(manifest.deploymentBlock);
    if (!anchor?.hash) throw new Error("Missing deployment block.");
    const identity = {
      factory: getAddress(manifest.contracts.factory),
      deploymentHash: anchor.hash,
      creator: signer.address,
    };
    const batch = options.batch && path.resolve(options.batch);
    if (batch) await mkdir(batch, { recursive: true });
    const file = batch && path.join(batch, "ranking.json");
    let record = file && (await readJson(file));
    if (!record) {
      const page = await readApi("/api/assets?sortBy=trending&limit=10");
      if (page.incomplete)
        throw new Error(
          "Trending ranking is incomplete. Retry before minting.",
        );
      baskets(page.assets);
      record = { ...identity, ranked: page.assets };
      if (file)
        await writeFile(file, JSON.stringify(record, null, 2), { flag: "wx" });
    }
    for (const [key, value] of Object.entries(identity)) {
      if (record[key] !== value)
        throw new Error("Batch belongs to another deployment or creator.");
    }
    const jobs = baskets(record.ranked);
    for (const [i, asset] of record.ranked.entries())
      console.log(`#${i + 1} ${asset.symbol ?? ""} ${asset.token}`);
    for (const job of jobs) {
      console.log(
        job.symbol,
        job.picks
          .map((pick) => {
            const rank =
              record.ranked.findIndex(
                (row: { token: string }) =>
                  getAddress(row.token) === pick.asset,
              ) + 1;
            return `#${rank}=${pick.weight}%`;
          })
          .join(" "),
      );
    }
    if (!options.mint) return;
    for (const row of record.ranked) {
      if ((await rpc.getCode(row.token)) === "0x")
        throw new Error(
          `${row.symbol} (${row.token}) is absent on this fork. Use a fork containing the ranked assets.`,
        );
    }

    const lib = launchLibrary();
    lib.rememberClankerLaunchHints(record.ranked);
    // Resolve the browser adapter's relative planning URL against the same preview.
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      nativeFetch(
        input === "/api/clanker/prepare" ? new URL(input, origin) : input,
        init,
      );
    // Space requests outside the adapter's request timeout and respect the preview's 8/minute limit.
    let nextPrepare = 0;
    const venue: VenueAdapter = {
      ...lib.clankerVenue,
      async prepareLaunch(context, draft) {
        await delay(Math.max(0, nextPrepare - Date.now()));
        nextPrepare = Date.now() + 8000;
        return lib.clankerVenue.prepareLaunch(context, draft);
      },
    };
    const backend = new lib.LiveBackend(
      manifest,
      rpc,
      async () => signer,
      venue,
    );
    const registry = new Contract(identity.factory, factoryAbi, rpc);
    for (const job of jobs) {
      const marker = path.join(present(batch), job.symbol + ".json");
      const saved = await readJson(marker);
      if (saved) {
        const logs = await registry.queryFilter(
          registry.filters.PortfolioLaunched(
            signer.address,
            saved.vault,
            saved.token,
          ),
          saved.fromBlock,
        );
        if (logs.length !== 1)
          throw new Error(
            `Unresolved ${job.symbol} attempt. Inspect ${marker} and the wallet's pending transactions before retrying.`,
          );
        const receipt = await rpc.getTransactionReceipt(
          logs[0].transactionHash,
        );
        await lib.recoverLaunchReceipt(
          backend,
          present(receipt),
          signer.address as Address,
        );
        console.log(
          job.symbol,
          "already confirmed",
          present(receipt).hash,
          saved.token,
        );
        continue;
      }
      const form = {
        ...defaultForm(null),
        ...lib.originalV5FixedFields,
        ...job,
        seed: "999999999",
        nav: "0.0000000001",
        dividends: "0",
        acc: "0",
        ret: "0",
        minStrategy: "0",
        buyTax: "2",
        sellTax: "2",
        minHold: "0",
        slippage: "1",
      };
      const funding = {
        mode: "inKind" as const,
        reserveBudget: "10",
        minimumCreatorShares: "1",
        antiSnipeEnabled: false,
        metadataURI: present(options["metadata-uri"]).replaceAll(
          "{symbol}",
          job.symbol,
        ),
      };
      let review = await lib.prepareOriginalLaunch(
        backend,
        signer.address as Address,
        form,
        funding,
      );
      if (review.plan.simulation === "needs-approval")
        review = await lib.reprepareApprovedLaunch(backend, review);
      if (review.plan.simulation !== "passed")
        throw new Error(
          job.symbol +
            ": " +
            review.plan.blockers.map((b) => b.message).join(", "),
        );
      const { predictedVault: vault, predictedToken: token } = present(
        review.plan.nativePlan,
      );
      // Reserve this slot before broadcasting; a restart recovers a mined transaction by its indexed event.
      await writeFile(
        marker,
        JSON.stringify({ vault, token, fromBlock: review.block.number }),
        { flag: "wx" },
      );
      const result = await backend.executeLaunch(review.plan);
      await lib.verifyOriginalLaunch(backend, review.plan, result);
      console.log(job.symbol, "confirmed", result.hash, token, vault);
    }
  } finally {
    rpc.destroy();
  }
}
run().catch((error) => {
  console.error(error.shortMessage ?? error.message);
  process.exitCode = 1;
});
