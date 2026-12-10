"use strict";
import {
  Contract,
  ContractRunner,
  JsonRpcProvider,
  formatEther,
  keccak256,
} from "ethers";
import type {
  DeploymentRecord,
  DeploymentReceipt,
} from "./deployment-types.cts";
type Getter = [string, string, unknown, string[]?];
const fork = require("../../contracts/config/base-fork.json");
const stable = require("../../frontend/config/base-usdt-route.json");
import { BASE, reviewedHooks } from "./deployment-policy.cts";

function expect(label: string, actual: unknown, expected: unknown) {
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
    throw new Error(`${label}: expected ${expected}, received ${actual}`);
  }
}

async function connectFork() {
  const url = new URL(
    process.env.LOCAL_BASE_RPC_URL ?? "http://127.0.0.1:8545",
  );
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "LOCAL_BASE_RPC_URL must point directly to an HTTP Anvil RPC on 127.0.0.1.",
    );
  }
  const provider = new JsonRpcProvider(url.href, undefined, {
    batchMaxCount: 1,
    cacheTimeout: -1,
    pollingInterval: 100,
  });
  const node = await provider.send("anvil_nodeInfo", []);
  expect("Local chain ID", (await provider.getNetwork()).chainId, fork.chainId);
  expect(
    "Anvil fork block",
    node.forkConfig?.forkBlockNumber,
    fork.blockNumber,
  );
  const block = await provider.getBlock(fork.blockNumber);
  expect("Pinned Base block hash", block?.hash, fork.blockHash);
  console.log(
    `Anvil chain ${fork.chainId}, Base chain ${fork.upstreamChainId} block ${fork.blockNumber} (${fork.blockHash})`,
  );
  return provider;
}

async function checkGetters(
  provider: JsonRpcProvider,
  name: string,
  address: string,
  settings: Getter[],
) {
  for (const [getter, type, expected, args = []] of settings) {
    const argumentTypes = args.map(() => "address").join(",");
    const contract = new Contract(
      address,
      [`function ${getter}(${argumentTypes}) view returns (${type})`],
      provider,
    );
    expect(`${name}.${getter}`, await contract[getter](...args), expected);
  }
}

async function requireCode(
  provider: JsonRpcProvider,
  entries: Record<string, string>,
) {
  for (const [name, address] of Object.entries(entries)) {
    if ((await provider.getCode(address)) === "0x")
      throw new Error(`Missing code for ${name} at ${address}.`);
  }
}

async function verifyNative(provider: JsonRpcProvider) {
  const { factory, hook, buyAdapter, feeEscrow, poolManager } = fork.native;
  await requireCode(provider, {
    ...fork.native,
    settlementToken: fork.settlementToken,
    referenceFactory: fork.referenceFactory,
  });
  await checkGetters(provider, "Clanker V5 factory", factory, [
    ["hook", "address", hook],
    ["poolManager", "address", poolManager],
    ["launchBuyAdapter", "address", buyAdapter],
    ["launchCreationEnabled", "bool", true],
  ]);
  await checkGetters(provider, "Clanker V5 hook", hook, [
    ["factory", "address", factory],
    ["poolManager", "address", poolManager],
    ["feeEscrow", "address", feeEscrow],
    ["launchBuyAdapter", "address", buyAdapter],
  ]);
  await checkGetters(provider, "Clanker fee escrow", feeEscrow, [
    ["hook", "address", hook],
    ["poolManager", "address", poolManager],
  ]);
  await checkGetters(provider, "Clanker buy adapter", buyAdapter, [
    ["factory", "address", factory],
    ["launchHook", "address", hook],
    ["poolManager", "address", poolManager],
  ]);
  const nativeFactory = new Contract(
    factory,
    [
      "function launchSupply() view returns (uint256)",
      "function nativeLaunchFee() view returns (uint256)",
      "function quoteConfig(address) view returns (bool registered, uint8 quoteDecimals, int24 startTick)",
    ],
    provider,
  );
  const settlement = new Contract(
    fork.settlementToken,
    ["function decimals() view returns (uint8)"],
    provider,
  );
  const quote = await nativeFactory.quoteConfig(fork.settlementToken);
  expect("Clanker settlement quote registered", quote.registered, true);
  expect(
    "Clanker settlement quote decimals",
    quote.quoteDecimals,
    await settlement.decimals(),
  );
  const supply = await nativeFactory.launchSupply();
  if (supply <= 0n)
    throw new Error("Clanker V5 launch supply must be positive.");
  console.log(
    `Clanker V5 wiring verified. Settlement ${fork.settlementToken}, ${quote.quoteDecimals} decimals. Native launch fee ${formatEther(await nativeFactory.nativeLaunchFee())} ETH.`,
  );
  return supply;
}

async function verifyFusion(
  provider: JsonRpcProvider,
  manifest: DeploymentRecord,
  supply: bigint,
) {
  const { factory, implementation, adapter, executor, guard, inventory } =
    manifest.contracts;
  if (!["clanker", "bankr"].includes(manifest.venue))
    throw new Error("Unsupported manifest venue.");
  const native: Record<string, string> =
    manifest.venue === "clanker"
      ? fork.native
      : { ...BASE.bankr, poolManager: BASE.poolManager };
  expect("Manifest chain ID", manifest.chainId, fork.chainId);
  expect("Manifest settlement", manifest.settlementToken, fork.settlementToken);
  expect("Manifest launch supply", manifest.maxSupply, supply);
  for (const [name, address] of Object.entries(native)) {
    expect(`Manifest native ${name}`, manifest.native?.[name], address);
  }
  expect("Manifest reference fee", manifest.referenceFee, fork.referenceFee);
  if (
    !Array.isArray(manifest.allowedHooks) ||
    !manifest.allowedHooks.some(
      (h: string) => h.toLowerCase() === native.hook.toLowerCase(),
    ) ||
    manifest.allowedHooks.some(
      (h: string) =>
        !reviewedHooks().some(
          (reviewed: string) => reviewed.toLowerCase() === h.toLowerCase(),
        ),
    )
  ) {
    throw new Error(
      "Local manifest must include its native hook and only the reviewed Clanker/Bankr hooks.",
    );
  }
  if (manifest.fork) {
    expect(
      "Manifest upstream chain ID",
      manifest.fork.chainId,
      fork.upstreamChainId,
    );
    expect(
      "Manifest fork block number",
      manifest.fork.blockNumber,
      fork.blockNumber,
    );
    expect("Manifest fork block hash", manifest.fork.blockHash, fork.blockHash);
  }
  if (
    typeof manifest.deploymentBlock !== "number" ||
    !Number.isSafeInteger(manifest.deploymentBlock) ||
    manifest.deploymentBlock <= fork.blockNumber
  ) {
    throw new Error(
      "Manifest must point to a deployment after the pinned Base block.",
    );
  }
  await requireCode(provider, {
    factory,
    implementation,
    adapter,
    executor,
    guard,
    inventory,
  });
  const common: Getter[] = [
    ["settlementToken", "address", fork.settlementToken],
    ["maxSupply", "uint256", supply],
    ["launchAdapter", "address", adapter],
    ["executor", "address", executor],
  ];
  await checkGetters(provider, "Fusion factory", factory, [
    ...common,
    ["implementation", "address", implementation],
  ]);
  await checkGetters(provider, "Fusion vault implementation", implementation, [
    ...common,
    ["priceGuard", "address", guard],
    ["inventoryCustody", "address", inventory],
  ]);
  const nativeBindings: Getter[] = [
    ["nativeFactory", "address", native.factory],
    ["nativeHook", "address", native.hook],
    ["poolManager", "address", native.poolManager],
  ];
  if (manifest.venue === "clanker")
    nativeBindings.push(
      ["nativeFeeEscrow", "address", native.feeEscrow],
      ["nativeBuyAdapter", "address", native.buyAdapter],
    );
  else
    nativeBindings.push(
      ["fusionFactory", "address", factory],
      ["feeLedger", "address", native.ledger],
      ["launchpadId", "uint64", manifest.launchpadId],
    );
  await checkGetters(
    provider,
    "Fusion native adapter",
    adapter,
    nativeBindings,
  );
  await checkGetters(provider, "Fusion executor", executor, [
    ["manager", "address", native.poolManager],
    ...manifest.allowedHooks.map(
      (hook): Getter => ["allowedHooks", "bool", true, [hook]],
    ),
  ]);
  if (
    manifest.executionVersion !== undefined &&
    manifest.executionVersion !== 2
  )
    throw new Error("Unsupported execution version.");
  if (manifest.executionVersion === 2) {
    await checkGetters(provider, "Typed route factory", factory, [
      ["executionVersion", "uint256", 2],
    ]);
    await checkGetters(provider, "Typed route executor", executor, [
      ["v3Factory", "address", stable.v3Factory],
      ["v3Router", "address", stable.swapRouter],
      ["weth", "address", "0x4200000000000000000000000000000000000006"],
    ]);
  }
  await checkGetters(provider, "Fusion treasury guard", guard, [
    ["factory", "address", fork.referenceFactory],
    ["fee", "uint24", fork.referenceFee],
  ]);
  await checkGetters(provider, "Fusion inventory", inventory, [
    ["manager", "address", native.poolManager],
  ]);
  if (manifest.usdtRouter) {
    const { usdt, usdc, pool, fee, swapRouter, v3Factory } = stable;
    await requireCode(provider, {
      usdtRouter: manifest.usdtRouter,
      usdt,
      usdc,
      pool,
      swapRouter,
      v3Factory,
    });
    await checkGetters(provider, "Fusion USDT router", manifest.usdtRouter, [
      ["factory", "address", factory],
      ["USDC", "address", usdc],
      ["USDT", "address", usdt],
      ["POOL", "address", pool],
      ["FEE", "uint24", fee],
      ["SWAP_ROUTER", "address", swapRouter],
    ]);
    await checkGetters(provider, "Stablecoin swap router", swapRouter, [
      ["factory", "address", v3Factory],
    ]);
    const v3 = new Contract(
      v3Factory,
      ["function getPool(address,address,uint24) view returns(address)"],
      provider,
    );
    expect(
      "Stablecoin V3 factory pool",
      await v3.getPool(usdc, usdt, fee),
      pool,
    );
    await checkGetters(provider, "Stablecoin pool", pool, [
      ["token0", "address", usdc],
      ["token1", "address", usdt],
      ["fee", "uint24", fee],
    ]);
    if (manifest.usdtRouterReceipt) {
      await verifyReceipt(
        "FusionUsdtRouter",
        manifest.usdtRouter,
        manifest.usdtRouterReceipt,
      );
    }
  }
  if (manifest.quickBuyRouter) {
    const artifact = require("../../contracts/dist/FusionQuickBuyRouter.json");
    const runtimeHash = keccak256(
      await provider.getCode(manifest.quickBuyRouter),
    );
    const legacyHash =
      "0x39f6d7d02541ad9ae857b4c99395f61d18c8f98dfa04038f9e749a1859007d8c";
    if (
      ![keccak256(artifact.deployedBytecode), legacyHash].includes(runtimeHash)
    )
      throw new Error("Unrecognized Quick Buy router bytecode.");
    await checkGetters(provider, "Quick Buy router", manifest.quickBuyRouter, [
      ["USDC", "address", stable.usdc],
      ["WETH", "address", "0x4200000000000000000000000000000000000006"],
      ["SWAP_ROUTER", "address", stable.swapRouter],
      ["MANAGER", "address", native.poolManager],
    ]);
    if (manifest.quickBuyRouterReceipt)
      await verifyReceipt(
        "FusionQuickBuyRouter",
        manifest.quickBuyRouter,
        manifest.quickBuyRouterReceipt,
      );
  }
  async function verifyReceipt(
    name: string,
    address: string,
    saved?: DeploymentReceipt,
  ) {
    const receipt = saved && (await provider.getTransactionReceipt(saved.hash));
    if (!saved || !receipt)
      throw new Error(
        `Deployment receipt for ${name} is missing from this fork.`,
      );
    expect(`${name} manifest contract`, saved.contract, name);
    expect(`${name} manifest address`, saved.address, address);
    expect(`${name} deployment status`, receipt.status, 1);
    expect(`${name} deployment address`, receipt.contractAddress, address);
    expect(`${name} deployment block`, receipt.blockNumber, saved.blockNumber);
    expect(`${name} deployment block hash`, receipt.blockHash, saved.blockHash);
  }
  if (manifest.receipts) {
    const entries = Object.entries({
      FusionInventory: inventory,
      [manifest.executionVersion === 2 ? "FusionExecutor" : "V4Executor"]:
        executor,
      V3TwapGuard: guard,
      [manifest.venue === "clanker"
        ? "FusionClankerAdapter"
        : "FusionBankrAdapter"]: adapter,
      FusionVault: implementation,
      [manifest.venue === "clanker"
        ? "FusionClankerFactory"
        : "FusionBankrFactory"]: factory,
    });
    expect(
      "Deployment receipt count",
      manifest.receipts.length,
      entries.length,
    );
    for (const [name, address] of entries) {
      const saved = manifest.receipts.find(
        (receipt: { contract: string }) => receipt.contract === name,
      );
      await verifyReceipt(name, address, saved);
    }
    expect(
      "First deployment block",
      manifest.deploymentBlock,
      Math.min(...manifest.receipts.map((r) => r.blockNumber)),
    );
  } else {
    console.log(
      "This legacy manifest has no deployment receipts. Verification uses current contract code and wiring.",
    );
  }
  if (manifest.usdtRouter)
    console.log(
      `Verified Fusion USDT router ${manifest.usdtRouter} and stablecoin pool ${stable.pool}.`,
    );
  console.log(
    `Six Fusion contracts verified. Factory ${factory}, deployment block ${manifest.deploymentBlock}.`,
  );
}

async function showDevAccount(provider: JsonRpcProvider) {
  const account = await (await provider.getSigner(1)).getAddress();
  const balance = await provider.getBalance(account);
  if (balance <= 0n)
    throw new Error(`Anvil development account ${account} needs local ETH.`);
  console.log(
    `Anvil development account #1: ${account} (${formatEther(balance)} local ETH)`,
  );
  return account;
}

function fail(error: unknown) {
  const detail =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  console.error(
    detail.shortMessage ??
      (error instanceof Error ? error.message : String(error)),
  );
  process.exitCode = 1;
}

export { fork, connectFork, verifyNative, verifyFusion, showDevAccount, fail };
