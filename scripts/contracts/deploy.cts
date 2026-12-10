#!/usr/bin/env node
import { present } from "../lib/values.cts";
("use strict");
// Generates unsigned deployment transactions by default. Broadcast is an explicit
// operator action and requires a matching DEPLOYER_PRIVATE_KEY in the environment.
import fs = require("node:fs");
import path = require("node:path");
import ethers = require("ethers");
import { loadHardhat } from "./hardhat-runtime.cts";
import {
  BASE,
  hooksFor,
  routerOptions,
  definitionsFor,
  readNativePolicy,
} from "./deployment-policy.cts";
import type {
  DeploymentRecord,
  DeploymentReceipt,
} from "./deployment-types.cts";
import type { Venue } from "../../frontend/src/fusion/live/types";
const stringify = (x: unknown) =>
  JSON.stringify(
    x,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  ) + "\n";
function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}
function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, stringify(value));
}
function uint(value: unknown, name: string) {
  if (
    !(
      (typeof value === "string" && /^\d+$/.test(value)) ||
      (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    )
  ) {
    throw new Error(
      `${name} must be an unsigned decimal string or a safe nonnegative integer.`,
    );
  }
  return BigInt(value);
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log(
      "Usage: node scripts/contracts/deploy.cts --config config/deploy.example.json|config/deploy.bankr.example.json [--out deployment-plan.json] [--broadcast]\n" +
        "Required: BASE_RPC_URL and config.deployer. Default: read-only unsigned plan.\n" +
        "--broadcast additionally requires DEPLOYER_PRIVATE_KEY matching config.deployer.\n" +
        "Only Base (8453); the script deploys infrastructure, never launches tokens or moves portfolio backing.",
    );
    return;
  }
  const file = arg("--config");
  if (!file) throw new Error("Supply --config; see --help.");
  const output = arg("--out") || "deployment-plan.json";
  if (fs.existsSync(output))
    throw new Error(
      "Output already exists. Preserve any previous or partial deployment record and choose a new --out path.",
    );
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  if (c.venue !== "clanker" && c.venue !== "bankr")
    throw new Error("Select venue clanker or bankr in the deployment file.");
  const venue: Venue = c.venue;
  if (!process.env.BASE_RPC_URL) throw new Error("BASE_RPC_URL is required.");
  const hre = loadHardhat();
  // Rebuild changed sources with the pinned local compiler before encoding any
  // deployment. Never silently deploy bytecode left over from an earlier edit.
  await hre.run("compile");
  const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL);
  if ((await provider.getNetwork()).chainId !== 8453n)
    throw new Error("This deployment command is for Base chain 8453 only.");
  const deployer = ethers.getAddress(c.deployer);
  const settlementToken = ethers.getAddress(c.settlementToken);
  const cap = uint(c.maxSupply, "maxSupply");
  const launchpadId =
    c.venue === "bankr" ? uint(c.launchpadId, "launchpadId") : undefined;
  if (launchpadId !== undefined && launchpadId >= 2n ** 64n)
    throw new Error("launchpadId must fit uint64.");
  uint(c.referenceFee, "referenceFee");
  if (cap < 1000n * 10n ** 18n || cap > 10n ** 33n)
    throw new Error("maxSupply outside supported range.");
  const native = { ...BASE[venue], poolManager: BASE.poolManager };
  const hooks = hooksFor(c.additionalAllowedHooks);
  const routers = routerOptions(c, settlementToken);
  const block = await provider.getBlock("latest");
  const at = { blockTag: present(block).number };
  const addresses = [
    ...new Set([
      ...(c.executionVersion === 2 ? [BASE.v3Router, BASE.weth] : []),
      settlementToken,
      BASE.poolManager,
      BASE.v3Factory,
      ...Object.values(native),
      ...hooks,
    ]),
  ];
  const code = await Promise.all(
    addresses.map(
      async (a) =>
        [a, await provider.getCode(a, present(block).number)] as [
          string,
          string,
        ],
    ),
  );
  for (const [a, value] of code)
    if (value === "0x") throw new Error(`Missing deployed code at ${a}`);
  const quote = new ethers.Contract(
    settlementToken,
    ["function decimals() view returns(uint8)"],
    provider,
  );
  const quoteDecimals = Number(await quote.decimals(at));
  if (quoteDecimals > 18)
    throw new Error(
      "Quote must have <=18 decimals and exact ordinary ERC20 transfers.",
    );
  const v3 = new ethers.Contract(
    BASE.v3Factory,
    ["function feeAmountTickSpacing(uint24) view returns(int24)"],
    provider,
  );
  if ((await v3.feeAmountTickSpacing(c.referenceFee, at)) <= 0n)
    throw new Error("Unsupported v3 reference fee tier.");
  let launchReadiness;
  try {
    launchReadiness = await readNativePolicy(
      provider,
      c.venue,
      settlementToken,
      cap,
      launchpadId,
      quoteDecimals,
      present(block).number,
    );
  } catch (_) {
    launchReadiness = {
      blockers: [
        {
          code: "NATIVE_POLICY_UNAVAILABLE",
          message:
            "Native suite wiring or policy could not be verified at the pinned block. Inspect the canonical suite and launchpad configuration.",
        },
      ],
      warnings: [],
    };
  }
  const nonce = await provider.getTransactionCount(deployer, "pending");
  const labels = [
    "inventory",
    "executor",
    "guard",
    "adapter",
    "implementation",
    "factory",
  ];
  const contracts = Object.fromEntries(
    labels.map((label, i) => [
      label,
      ethers.getCreateAddress({ from: deployer, nonce: nonce + i }),
    ]),
  );
  const prefix = c.venue === "clanker" ? "FusionClanker" : "FusionBankr";
  const definitions = definitionsFor(
    c.venue,
    contracts,
    native,
    settlementToken,
    cap,
    c.referenceFee,
    hooks,
    launchpadId,
    routers,
    c.executionVersion,
  );
  const transactions = [];
  for (let i = 0; i < definitions.length; ++i) {
    const [label, name, args] = definitions[i];
    const artifact = await hre.artifacts.readArtifact(name);
    const cf = new ethers.ContractFactory(artifact.abi, artifact.bytecode);
    const tx = await cf.getDeployTransaction(...args);
    if (ethers.getBytes(tx.data).length > 49152)
      throw new Error(`Complete init code too large: ${name}`);
    transactions.push({
      label,
      contract: name,
      predictedAddress: ethers.getCreateAddress({
        from: deployer,
        nonce: nonce + i,
      }),
      constructorArguments: args,
      transaction: {
        from: deployer,
        chainId: 8453,
        nonce: nonce + i,
        value: "0",
        data: tx.data,
      },
    });
  }
  const manifest: DeploymentRecord = {
    schemaVersion: 1,
    venue: c.venue,
    chainId: 8453,
    deployer,
    startingNonce: nonce,
    executionVersion: c.executionVersion,
    settlementToken,
    quoteDecimals,
    maxSupply: cap,
    referenceFee: c.referenceFee,
    launchpadId,
    contracts,
    usdtRouter: transactions.find((item) => item.label === "usdtRouter")
      ?.predictedAddress,
    quickBuyRouter: transactions.find((item) => item.label === "quickBuyRouter")
      ?.predictedAddress,
    native,
    allowedHooks: hooks,
    launchReadiness: {
      ...launchReadiness,
      fullLaunchSimulation: false,
      requiresNativeLaunchPlan: true,
    },
    block: {
      number: present(block).number,
      hash: present(block).hash,
      timestamp: present(block).timestamp,
    },
    status: "unsigned; predicted addresses only; no deployment",
    warning:
      "Use the exact nonce order. Bankr adapter permanently binds the predicted factory. A different transaction from this deployer invalidates this plan.",
    codeHashes: Object.fromEntries(
      code.map(([a, v]) => [a, ethers.keccak256(v)]),
    ),
    transactions,
  };
  if (
    (await provider.getBlock(present(block).number))?.hash !==
    present(block).hash
  )
    throw new Error(
      "Policy block changed; discard this plan and prepare again.",
    );
  save(output, manifest);
  console.log(
    `Saved ${c.venue} deployment plan for ${deployer}: ${transactions.length} transactions, nonces ${nonce}–${nonce + transactions.length - 1}.`,
  );
  if (!process.argv.includes("--broadcast")) return;
  if (launchReadiness.blockers.length)
    throw new Error(
      "Unsigned plan saved, but native policy has blockers. Infrastructure broadcast was not attempted; resolve policy and generate a fresh plan.",
    );
  if (!process.env.DEPLOYER_PRIVATE_KEY)
    throw new Error(
      "--broadcast requires DEPLOYER_PRIVATE_KEY. Unsigned plan was saved.",
    );
  const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (wallet.address !== deployer)
    throw new Error("Private key does not match configured deployer.");
  const receipts: DeploymentReceipt[] = [];
  // Check nonce immediately before every broadcast. Do not run concurrent
  // transactions from this EOA: all immutable address links depend on this order.
  for (const item of transactions) {
    if (
      (await provider.getTransactionCount(deployer, "pending")) !==
      item.transaction.nonce
    )
      throw new Error(
        "Nonce changed; stop and inspect partial-deployment receipt file.",
      );
    const tx = await wallet.sendTransaction(item.transaction);
    manifest.status = "partially deployed; transaction pending";
    manifest.pendingTransaction = {
      contract: item.contract,
      hash: tx.hash,
      nonce: item.transaction.nonce,
    };
    manifest.receipts = receipts;
    save(output, manifest);
    console.log(`${item.contract}: submitted ${tx.hash}`);
    const receipt = await tx.wait();
    if (
      present(receipt).status !== 1 ||
      !present(receipt).contractAddress ||
      ethers.getAddress(present(present(receipt).contractAddress)) !==
        item.predictedAddress
    )
      throw new Error("Deployment failed or address mismatch.");
    const confirmed = {
      contract: item.contract,
      address: present(present(receipt).contractAddress),
      hash: present(receipt).hash,
      blockNumber: present(receipt).blockNumber,
      blockHash: present(receipt).blockHash,
      gasUsed: present(receipt).gasUsed.toString(),
    };
    if (item.label === "quickBuyRouter" || item.label === "usdtRouter")
      manifest[item.label + "Receipt"] = confirmed;
    else receipts.push(confirmed);
    manifest.status =
      item === transactions.at(-1) ? "deployed" : "partially deployed";
    delete manifest.pendingTransaction;
    manifest.receipts = receipts;
    save(output, manifest);
  }
  const factory = new ethers.Contract(
    contracts.factory,
    (await hre.artifacts.readArtifact(prefix + "Factory")).abi,
    provider,
  );
  if (
    (await factory.implementation()) !== contracts.implementation ||
    (await factory.launchAdapter()) !== contracts.adapter
  )
    throw new Error("Post-deployment binding mismatch.");
  console.log(
    `Six ${c.venue} infrastructure contracts and ${transactions.length - 6} configured routers deployed; factory bindings checked. No portfolio was launched.`,
  );
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.shortMessage || e.message);
    process.exitCode = 1;
  });
export { main };
