// Run through npm run demo:populate (the frontend package supplies the TS bundler).
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { JsonRpcProvider, type JsonRpcSigner } from "ethers";
import { baseFork } from "../../packages/fusion-read/src/baseFork";
const fork = baseFork();
import { integer as setting } from "./settings.cts";
import { populateIndexDemo } from "./populate-index-demo";
import { demoIndexDeployment } from "../../frontend/src/fusion/live/demoConfiguration";
import { LiveBackend } from "../../frontend/src/fusion/live/backend";
import { demoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import { executeDemoPortfolio } from "../../frontend/src/fusion/live/demoExecution";
import { nativeDeployment, readApplicationConfiguration } from "../../frontend/src/fusion/live/server/config";
import { asAddress, hashValue } from "../../frontend/src/fusion/live/units";
import {
  ClankerPreparationError,
  clankerVenue,
} from "../../frontend/src/fusion/live/venues/clanker";
import type { VenueAdapter } from "../../frontend/src/fusion/live/types";
import { describeAppConfigError, networkCause, readAppConfig } from "./batch/app-config";
import { failureExit } from "./batch/interruption";
import { populateRequest } from "./populate-request";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function readRecord(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!record(value)) throw new Error("Invalid journal file " + file);
    return value;
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}
function saveNew(file: string, value: object) {
  writeFileSync(file, JSON.stringify(value) + "\n", {
    flag: "wx",
    flush: true,
  });
}

async function main() {
  const request = populateRequest(process.argv.slice(2), process.env);
  if (request.kind === "error") throw new Error(request.error.detail);
  if (request.value.kind === "help") {
    console.log(
      "Preview: npm run demo:populate [-- --history 96]\n" +
        "Run: add --run --state ABSOLUTE_DIR (native-only deployments also require --metadata-uri HTTPS_OR_IPFS_URI)\n" +
        "--live-count N stops after N total live launches (0 for history only). Default: continuous.\n" +
        "--images PATH adds the downloaded 96-image catalog to deposit-index metadata.\n" +
        "Set FRONTEND_URL and RPC_URL to your disposable demo instance.",
    );
    return;
  }
  if (request.value.kind === "preview") {
    const { history, uri } = request.value;
    for (let i = 0; i <= history; i++) {
      const { phase, form, buyUsdcRaw } = demoPortfolio(i, history, uri);
      console.log(
        form.symbol,
        form.name,
        JSON.stringify(phase),
        JSON.stringify(form.picks),
        String(buyUsdcRaw) + " raw USDC",
      );
    }
    return;
  }
  const { workflow, state: dir, history, live, uri, images, origin, rpcUrl, remoteWallet, batch } = request.value;
  const read = await readAppConfig(origin);
  if (read.kind === "error") throw Object.assign(new Error(describeAppConfigError(origin, read.error)), { code: read.error.code });
  const response = read.value;
  const config = response.body;
  if (
    response.ok &&
    record(config) &&
    config.configured === true &&
    demoIndexDeployment(config)
  ) {
    if (remoteWallet !== undefined) {
      const file = process.env.FUSION_DEPLOYMENT_FILE;
      if (!file || config.localWalletRpc !== remoteWallet)
        throw new Error("Unexpected split wallet configuration.");
      const { parseIndexDeployment } = await import("../../packages/fusion-read/src/indexDeployment.js");
      const local = parseIndexDeployment(readRecord(file));
      const remote = parseIndexDeployment(demoIndexDeployment(config));
      if (hashValue(local) !== hashValue(remote)) throw new Error("Split deployment mismatch.");
    }
    await populateIndexDemo(config, origin, rpcUrl, {
      workflow,
      readConcurrency: setting(process.env.DEMO_RPC_READ_CONCURRENCY, "DEMO_RPC_READ_CONCURRENCY", 1, 16),
      batchStallMs: setting(process.env.RPC_BATCH_STALL_MS, "RPC_BATCH_STALL_MS", 0, 120000),
      state: dir,
      history,
      live,
      images,
      batch,
    });
    return;
  }
  if (workflow === "seed") throw new Error("Fast population requires the local V6 deployment.");
  if (!/^(ipfs|https):\/\/[^\s]+$/.test(uri) || uri.length > 2040)
    throw new Error("Native demo requires a finalized --metadata-uri.");
  const { FUSION_DEPLOYMENT_FILE, FUSION_INDEX_DEPLOYMENT_FILE } = process.env;
  const manifest = nativeDeployment(await readApplicationConfiguration(FUSION_DEPLOYMENT_FILE, FUSION_INDEX_DEPLOYMENT_FILE));
  if (
    !response.ok ||
    !record(config) ||
    config.configured !== true ||
    config.localWalletRpc !== rpcUrl.origin ||
    hashValue(config.manifest) !== hashValue(manifest) ||
    manifest.chainId !== fork.chainId ||
    !manifest.quickBuyRouter ||
    manifest.venue !== "clanker" ||
    !manifest.deploymentBlock
  )
    throw new Error(
      "The demo frontend must serve this checkout's verified local manifest, RPC and Quick Buy router.",
    );

  const rpc = new JsonRpcProvider(rpcUrl.href, undefined, {
    cacheTimeout: -1,
    pollingInterval: 150,
  });
  const appRpc = new JsonRpcProvider(
    new URL("/api/rpc", origin).href,
    undefined,
    { cacheTimeout: -1 },
  );
  async function sharedHead() {
    const heights = await Promise.all([
      rpc.getBlockNumber(),
      appRpc.getBlockNumber(),
    ]);
    const height = Math.max(...heights);
    const [walletBlock, appBlock] = await Promise.all([
      rpc.getBlock(height),
      appRpc.getBlock(height),
    ]);
    if (!walletBlock?.hash || walletBlock.hash !== appBlock?.hash)
      throw new Error(
        `The demo frontend and wallet RPC disagree at block ${height}. Check both endpoints.`,
      );
    return walletBlock;
  }
  async function checkedSigner(signer: JsonRpcSigner) {
    await sharedHead();
    return signer;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const node: unknown = await rpc.send("anvil_nodeInfo", []);
    if (
      !record(node) ||
      !record(node.forkConfig) ||
      Number(node.forkConfig.forkBlockNumber) !== fork.blockNumber ||
      (await rpc.getNetwork()).chainId !== BigInt(fork.chainId) ||
      (await appRpc.getNetwork()).chainId !== BigInt(fork.chainId) ||
      (await rpc.getBlock(fork.blockNumber))?.hash !== fork.blockHash
    )
      throw new Error("Expected Anvil on the pinned Base fork.");
    const anchor = await rpc.getBlock(manifest.deploymentBlock);
    const head = await sharedHead();
    if (
      !anchor?.hash ||
      !head?.hash ||
      (await rpc.getCode(manifest.quickBuyRouter)) === "0x"
    )
      throw new Error("Missing deployment anchor or Quick Buy router.");
    const creator = await rpc.getSigner(2),
      trader = await rpc.getSigner(3);
    const creatorAddress = asAddress(creator.address),
      traderAddress = asAddress(trader.address);
    const identity = hashValue({
      scenario: 1,
      manifest,
      anchor: anchor.hash,
      creatorAddress,
      traderAddress,
      history,
      uri,
    });
    mkdirSync(dir, { recursive: true });
    const header = join(dir, "run.json");
    if (!readRecord(header))
      saveNew(header, {
        identity,
        epoch: head.timestamp,
        hash: head.hash,
        block: head.number,
      });
    const run = readRecord(header);
    if (
      !run ||
      run.identity !== identity ||
      typeof run.epoch !== "number" ||
      !Number.isSafeInteger(run.epoch) ||
      typeof run.block !== "number" ||
      (await rpc.getBlock(run.block))?.hash !== run.hash
    )
      throw new Error(
        "Journal belongs to another scenario, fork head, manifest or wallet pair.",
      );

    let nextPrepare = 0;
    const venue: VenueAdapter = {
      ...clankerVenue,
      async prepareLaunch(context, draft) {
        for (let attempt = 1; ; attempt++) {
          await sleep(Math.max(0, nextPrepare - Date.now()));
          nextPrepare = Date.now() + 8000;
          try {
            return await clankerVenue.prepareLaunch(
              context,
              draft,
              new URL("/api/clanker/prepare", origin).href,
            );
          } catch (error) {
            // Each unsalted read-only preparation chooses a fresh native address search range.
            if (
              draft.salt ||
              attempt >= 4 ||
              !(error instanceof ClankerPreparationError) ||
              error.code !== "SALT_SEARCH_EXHAUSTED"
            )
              throw error;
          }
        }
      },
    };
    const issuer = new LiveBackend(
      manifest,
      rpc,
      () => checkedSigner(creator),
      venue,
    );
    const buyer = new LiveBackend(
      manifest,
      rpc,
      () => checkedSigner(trader),
      venue,
    );

    let nextLive = 0;
    for (let i = 0; i < history + live && !abort.signal.aborted; i++) {
      const slot = demoPortfolio(i, history, uri);
      const { form, phase } = slot;
      const base = join(dir, form.symbol);
      const done = readRecord(base + ".json");
      if (done) {
        if (
          typeof done.block !== "number" ||
          typeof done.blockHash !== "string" ||
          (await rpc.getBlock(done.block))?.hash !== done.blockHash
        )
          throw new Error(
            form.symbol +
              " receipt block changed. Select the matching fork and journal.",
          );
        continue;
      }
      if (readRecord(base + ".pending.json"))
        throw new Error(
          "Interrupted slot " +
            base +
            ". Inspect its evidence before resuming; see docs/testing/FORK-SCENARIOS.md.",
        );
      if (phase.kind === "live") {
        try {
          await sleep(Math.max(0, nextLive - Date.now()), undefined, {
            signal: abort.signal,
          });
        } catch (error) {
          if (abort.signal.aborted) break;
          throw error;
        }
        nextLive = Date.now() + 60000;
      }
      if (abort.signal.aborted) break;
      const tip = await sharedHead();
      const pending = await rpc.getBlock("pending");
      if (!pending)
        throw new Error("Missing pending block for the Anvil clock.");
      const scheduled =
        phase.kind === "history"
          ? run.epoch + phase.offsetSeconds
          : tip.timestamp;
      // A permanent exclusive reservation prevents two runners using this journal from racing this slot.
      saveNew(base + ".pending.json", {
        symbol: form.symbol,
        account: creatorAddress,
        trader: traderAddress,
        beforeBlock: tip.number,
        beforeHash: tip.hash,
      });
      // A restored Anvil can resume its wall clock years behind the imported head.
      if (scheduled > tip.timestamp || pending.timestamp < tip.timestamp) {
        await rpc.send("evm_setNextBlockTimestamp", [
          Math.max(scheduled, tip.timestamp + 1),
        ]);
        await rpc.send("evm_mine", []);
      }
      function progress(event: object) {
        appendFileSync(
          base + ".jsonl",
          JSON.stringify(event, (_, v: unknown) =>
            typeof v === "bigint" ? v.toString() : v,
          ) + "\n",
          { flush: true },
        );
      }
      const result = await executeDemoPortfolio(
        slot,
        { account: creatorAddress, backend: issuer },
        { account: traderAddress, backend: buyer },
        progress,
      );
      saveNew(base + ".json", result);
      console.log(JSON.stringify(result));
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    appRpc.destroy();
    rpc.destroy();
  }
}
main().catch((error: unknown) => {
  // A bare "fetch failed" hides its cause; add a stable label without the request URL.
  console.error(error instanceof Error ? `${error.message} (${networkCause(error)})` : error);
  process.exitCode = failureExit(error);
});
