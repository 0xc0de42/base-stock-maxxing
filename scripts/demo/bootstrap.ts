import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { Contract, JsonRpcProvider } from "ethers";
import path from "node:path";
import { IndexClient } from "../../frontend/src/fusion/index/client";
import { parseIndexDeployment } from "../../frontend/src/fusion/index/types";
import { demoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import { asAddress } from "../../frontend/src/fusion/live/units";
import fork from "../../contracts/config/base-fork.json";
const repo = process.env.DEMO_REPO_ROOT || path.resolve(process.cwd(), "..");
const { scenario } = require(path.join(repo, "scripts/demo/settings.cts"));
const { connectFork } = require(
  path.join(repo, "scripts/contracts/base-fork.cts"),
);
const { fund, verifyFunding, validateAccounts, prepareAccounts } = require(
  path.join(repo, "scripts/demo/funding.cts"),
);

const directory = process.env.DEMO_STATE_DIR || "/demo",
  deploymentFile = directory + "/deployment.json";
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
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      stdio: "inherit",
    });
    const stop = () => child.kill("SIGTERM");
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    child.once("error", reject);
    child.once("exit", (code) => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      code === 0
        ? resolve()
        : reject(
            new Error(
              `${file} did not complete. Inspect /demo/bootstrap.pending.json before recovery.`,
            ),
          );
    });
  });
}
async function verify(provider: JsonRpcProvider, raw: any) {
  const manifest = parseIndexDeployment(raw);
  if (
    raw.status !== "deployed" ||
    manifest.chainId !== fork.chainId ||
    raw.fork?.blockHash !== fork.blockHash ||
    raw.fork?.blockNumber !== fork.blockNumber ||
    raw.fork?.chainId !== fork.upstreamChainId
  )
    throw new Error("Deployment is not from this pinned fork.");
  const client = new IndexClient(manifest, provider),
    head = await client.block();
  await client.validate(head);
  for (const address of Object.values(manifest.contracts))
    if ((await provider.getCode(address)) === "0x")
      throw new Error("Deployment code is missing.");
  for (const key of ["factory", "executor"] as const) {
    const address = manifest.contracts[key];
    const saved = raw.receipts?.find(
      (receipt: any) =>
        receipt.address?.toLowerCase() === address.toLowerCase(),
    );
    const receipt = saved && (await provider.getTransactionReceipt(saved.hash));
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
    Array.from({ length: 6 }, (_, i) => demoPortfolio(i, 6, "").form.picks)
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
        ready.factory !== manifest.contracts.factory ||
        ready.history !== settings.history ||
        settings.live > ready.live ||
        (await provider.getBlock(ready.block))?.hash !== ready.hash
      )
        throw new Error(
          "Accounts, scenario, funding ceiling or chain checkpoint changed. Restore matching settings or reset the demo.",
        );
      await verifyFunding(provider, read(path.join(directory, "funding.json")));
      console.log(
        "Existing deployment, routes, accounts and funding checkpoint verified; no redeployment or repeated funding.",
      );
      return;
    }
    if (existsSync(deploymentFile))
      throw new Error(
        "A deployment exists without a completed bootstrap. Inspect it before resetting.",
      );
    if (process.argv.includes("--verify"))
      throw new Error("Bootstrap has not completed.");
    // Reserve initialization before the first transaction, even across two Compose invocations.
    writeFileSync(
      pendingFile,
      JSON.stringify({ phase: "prepare-accounts", accounts, settings }),
      { flag: "wx", flush: true },
    );
    const initialization = await prepareAccounts(provider);
    save(pendingFile, { phase: "deploy", accounts, settings, initialization });
    await run(path.join(repo, "scripts/contracts/deploy-index-local.cts"), [
      "--manifest",
      deploymentFile,
    ]);
    const manifest = await verify(provider, read(deploymentFile));
    save(pendingFile, { phase: "fund", accounts, settings, initialization });
    save(path.join(directory, "funding.json"), {
      ...(await fund(provider)),
      initialization,
    });
    const head = await provider.getBlock("latest");
    save(readyFile, {
      ...settings,
      accounts,
      factory: manifest.contracts.factory,
      block: head!.number,
      hash: head!.hash,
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
  process.exitCode = 1;
});
