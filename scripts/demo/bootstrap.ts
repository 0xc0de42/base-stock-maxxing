import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { Contract, JsonRpcProvider } from "ethers";
import { recovery, showcase } from "./showcase";
import { previousShowcase, reviewShowcase, verifyPreviousPopulation } from "./showcase-journal";
import { verifyLaunch } from "./launch-evidence";
import { loadDemoImages } from "./demo-images";
import { verifyBigTech } from "./seed/stocks";
import { record } from "./records.cts";
import path from "node:path";
import { IndexClient } from "../../frontend/src/fusion/index/client";
import { parseIndexDeployment } from "../../frontend/src/fusion/index/types";
import { demoPortfolio } from "./portfolio";
import { asAddress } from "../../frontend/src/fusion/live/units";
import { baseFork } from "../../packages/fusion-read/src/baseFork";
const fork = baseFork();
import {present} from "../lib/values.cts";
const repo = present(process.env.DEMO_REPO_ROOT);
const { scenario } = require(path.join(repo, "scripts/demo/settings.cts"));
const { connectFork } = require(
  path.join(repo, "scripts/contracts/base-fork.cts"),
);
const { fund, fundAdditionalWallets, verifyFunding, validateAccounts, prepareAccounts, topUpDemoWallets } = require(
  path.join(repo, "scripts/demo/funding.cts"),
);
import { runBatch } from "./batch/driver";
import { runStep } from "./batch/step";
import { stopOnSignal } from "./run-lock";
import { recordManifest } from "./batch/manifest-io";

// `--batch <sha>` appends a release batch to this verified, already bootstrapped fork.
const batchArgument = process.argv.indexOf("--batch");
const batchSha = batchArgument === -1 ? undefined : process.argv[batchArgument + 1];

const indexed = process.env.DEMO_INDEXED_PRESET === "1";
const directory = present(process.env.DEMO_STATE_DIR),
  deploymentFile = path.join(directory, indexed ? "indexed.json" : "deployment.json");
const readyFile = directory + "/bootstrap.json",
  pendingFile = directory + "/bootstrap.pending.json";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
function save(file: string, value: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 2) + "\n", {
    flush: true,
  });
  renameSync(file + ".tmp", file);
}
async function run(file: string, args: string[]) {
  const stop = stopOnSignal();
  try {
    const result = await runStep(file, args, { signal: stop.signal });
    if (result.kind === "error")
      throw new Error(`${file} did not complete. Inspect /demo/bootstrap.pending.json before recovery.`);
  } finally {
    stop.dispose();
  }
}
async function verify(provider: JsonRpcProvider, raw: unknown) {
  const manifest = parseIndexDeployment(raw);
  record(raw);
  if (indexed) {
    record(raw.fork);
    if (raw.fork.blockHash !== fork.blockHash || raw.fork.blockNumber !== fork.blockNumber ||
        raw.fork.chainId !== fork.upstreamChainId ||
        manifest.executionVersion !== 5 || manifest.routePolicyVersion === undefined ||
        !manifest.preview || manifest.settlementToken.toLowerCase() !== fork.settlementToken.toLowerCase() ||
        await provider.getCode(manifest.preview) === "0x") {
      throw new Error("Expected the indexed local factory, Base USDC and a deployed preview.");
    }
  } else {
    record(raw.fork);
    if (manifest.issuanceModel !== "deposit" || raw.status !== "deployed" ||
        manifest.chainId !== fork.chainId || raw.fork.blockHash !== fork.blockHash ||
        raw.fork.blockNumber !== fork.blockNumber || raw.fork.chainId !== fork.upstreamChainId) {
      throw new Error("Deployment is not from this pinned fork.");
    }
  }
  if (!Array.isArray(raw.receipts)) throw new Error("Missing deployment receipts.");
  const client = new IndexClient(manifest, provider),
    head = await client.block();
  await client.validate(head);
  for (const address of Object.values(manifest.contracts))
    if ((await provider.getCode(address)) === "0x")
      throw new Error("Deployment code is missing.");
  const preview = manifest.executionVersion === 5 ? manifest.preview : undefined;
  const deployed = { factory: manifest.contracts.factory, executor: manifest.contracts.executor,
    ...(preview && { preview }) };
  for (const [key, address] of Object.entries(deployed)) {
    const saved: unknown = raw.receipts.find((value: unknown) =>
      value && typeof value === "object" && "address" in value &&
      typeof value.address === "string" && value.address.toLowerCase() === address.toLowerCase());
    record(saved);
    if (typeof saved.hash !== "string" || typeof saved.blockNumber !== "number") {
      throw new Error(`Invalid ${key} deployment receipt.`);
    }
    const receipt = await provider.getTransactionReceipt(saved.hash);
    if (
      !receipt ||
      receipt.status !== 1 ||
      receipt.contractAddress?.toLowerCase() !== address.toLowerCase() ||
      receipt.blockNumber !== saved.blockNumber ||
      receipt.blockHash !== saved.blockHash ||
      (await provider.getBlock(saved.blockNumber))?.hash !== saved.blockHash
    )
      throw new Error(
        `Missing or changed ${key} deployment receipt. Restore matching chain state or reset the demo.`,
      );
  }
  if (indexed) return manifest;
  const implementation = new Contract(
    manifest.contracts.implementation,
    [
      "function factory() view returns(address)",
      "function executor() view returns(address)",
      "function settlementToken() view returns(address)",
      "function closed() view returns(bool)",
    ],
    provider,
  );
  if (
    (await implementation.factory()) !== manifest.contracts.factory ||
    (await implementation.executor()) !== manifest.contracts.executor ||
    (await implementation.settlementToken()) !== manifest.settlementToken ||
    !(await implementation.closed())
  )
    throw new Error("Index implementation wiring changed.");
  const assets = new Set(
    Array.from({ length: 6 }, (_, i) => demoPortfolio(i, 6).form.picks)
      .flat()
      .map((p) => p.asset),
  );
  for (const asset of assets) await client.route(asAddress(asset), head);
  return manifest;
}
async function main() {
  mkdirSync(directory, { recursive: true });
  const settings = scenario();
  const provider: JsonRpcProvider = await connectFork();
  try {
    await validateAccounts(provider);
    if (settings.creatorUsdc > 1000000 || settings.traderUsdc > 1000000)
      throw new Error(
        "Scenario exceeds the fixed per-account USDC allocation.",
      );
    const accounts = await Promise.all(
      [0, 2, 3].map(async (index) => (await provider.getSigner(index)).address),
    );
    if (existsSync(pendingFile))
      throw new Error(
        "Bootstrap was interrupted. Inspect /demo/bootstrap.pending.json; restore a complete backup or reset the disposable demo.",
      );
    if (existsSync(readyFile)) {
      if (!existsSync(deploymentFile))
        throw new Error(
          "Deployment manifest is missing. Restore the matching volume or reset.",
        );
      const ready = read(readyFile),
        manifest = await verify(provider, read(deploymentFile));
      if (
        JSON.stringify(ready.accounts) !== JSON.stringify(accounts) ||
        (ready.factory !== manifest.contracts.factory &&
          !(indexed && manifest.executionVersion === 5 &&
            manifest.previousIndexDeployment?.contracts.factory === ready.factory)) ||
        ready.history !== settings.history ||
        settings.live > ready.live ||
        (await provider.getBlock(ready.block))?.hash !== ready.hash
      )
        throw new Error(
          "Accounts, scenario, funding ceiling or chain checkpoint changed. Restore matching settings or reset the demo.",
        );
      await verifyFunding(provider, read(path.join(directory, "funding.json")));
      if (indexed && manifest.executionVersion === 5 && manifest.contracts.factory === ready.factory) {
        if (ready.scenario !== showcase.version && ready.scenario !== previousShowcase) throw new Error(recovery);
        const file = path.join(directory, "population", "run.json");
        if (ready.scenario === previousShowcase || existsSync(file)) {
          if (!existsSync(file)) throw new Error(recovery);
          const images = process.env.DEMO_IMAGES === "none" ? undefined : loadDemoImages(path.join(repo, "frontend/config/demo-images.json"));
          const run = reviewShowcase(ready.scenario, read(file), {
            manifest, history: settings.history, creatorAddress: accounts[1], traderAddress: accounts[2],
            imageCatalog: images?.digest,
          });
          if (run.kind === "error" || (await provider.getBlock(run.value.block))?.hash !== run.value.hash) throw new Error(recovery);
          if (run.value.kind === "historical") {
            const status = await verifyPreviousPopulation(run.value, settings.history, settings.live,
              name => read(path.join(directory, "population", name)),
              async (number, hash) => (await provider.getBlock(number))?.hash === hash,
              (slot, saved) => verifyLaunch(provider, manifest.contracts.factory, slot, saved, accounts[1], accounts[2]));
            if (status.kind === "error") throw new Error(status.error + ". " + recovery);
          }
        }
      }
      console.log(
        "Existing deployment, accounts and funding checkpoint verified; no redeployment or repeated funding.",
      );
      if (batchSha !== undefined) {
        if (!indexed) throw new Error("Release batches require the indexed preset.");
        const curated = process.env.DEMO_CURATED_BUNDLE ?? "node_modules/.cache/fusion-demo/curated.cjs";
        if (!["node_modules/.cache/fusion-demo/curated.cjs", "/app/frontend/curated.cjs"].includes(curated))
          throw new Error("Unexpected curated bundle.");
        const outcome = await runBatch({ provider, root: directory, sha: batchSha, originals: settings.history,
          images: process.env.DEMO_IMAGES === "none" ? undefined : path.join(repo, "frontend/config/demo-images.json"),
          curatedBundle: curated, run: runStep, retryDelayMs: 5_000, topUp: topUpDemoWallets, now: () => new Date(),
          manifest: stop => recordManifest(provider, directory, batchSha, stop, new Date()) });
        // The release coordinator reads only this final line.
        console.log(JSON.stringify(outcome));
        if (outcome.status !== "complete") process.exitCode = 1;
      }
      return;
    }
    if (batchSha !== undefined) throw new Error("Bootstrap has not completed. A release batch needs an initialized fork.");
    if (["deployment.json", "indexed.json", "funding.json", "population"].some(name => existsSync(path.join(directory, name))))
      throw new Error(
        "A deployment exists without a completed bootstrap. Inspect it before resetting.",
      );
    if (process.argv.includes("--verify"))
      throw new Error("Bootstrap has not completed.");
    if (indexed) {
      const stocks = await verifyBigTech(provider, fork);
      if (stocks.kind === "error") throw new Error(stocks.error);
    }
    // Reserve initialization before the first transaction, even across two Compose invocations.
    writeFileSync(
      pendingFile,
      JSON.stringify({ phase: "prepare-accounts", accounts, settings }),
      { flag: "wx", flush: true },
    );
    const initialization = await prepareAccounts(provider);
    async function fundWallets() {
      save(pendingFile, { phase: "fund", accounts, settings, initialization });
      save(path.join(directory, "funding.json"), {
        ...(await fund(provider)),
        initialization,
      });
    }
    // The indexed preview requires funded accounts 0 and 15 at deployment.
    if (indexed) await fundWallets();
    save(pendingFile, { phase: "deploy", accounts, settings, initialization });
    const deploy = indexed ? "deploy-clanker-vault-local.cts" : "deploy-index-local.cts";
    await run(path.join(repo, "scripts/contracts", deploy), [
      ...(indexed ? ["--indexed-markets"] : []),
      "--manifest", deploymentFile,
    ]);
    const manifest = await verify(provider, read(deploymentFile));
    if (!indexed) await fundWallets();
    await fundAdditionalWallets(provider);
    const head = await provider.getBlock("latest");
    if (!head?.hash) throw new Error("No confirmed bootstrap block.");
    save(readyFile, {
      ...settings,
      ...(indexed && { scenario: showcase.version }),
      accounts,
      factory: manifest.contracts.factory,
      block: head.number,
      hash: head.hash,
    });
    unlinkSync(pendingFile);
    console.log(
      `Demo ready. Creator ${accounts[1]}, trader ${accounts[2]}. USDC budget: ${settings.creatorUsdc} / ${settings.traderUsdc}.`,
    );
  } finally {
    provider.destroy();
  }
}
main().catch((error) => {
  console.error(error.message);
  if (batchSha !== undefined)
    console.log(JSON.stringify({ check: "demo-batch", status: "failed", sha: batchSha, phase: "unreserved", code: "BATCH_PRECONDITION_FAILED",
      manifest: { status: "unavailable", code: "BATCH_NOT_RESERVED" } }));
  process.exitCode = 1;
});
