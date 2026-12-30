import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { AbiCoder, getBytes, keccak256, zeroPadValue, type JsonRpcProvider } from "ethers";
import { type ForkProfile, localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { BASE_FACTORY, BASE_HOOK } from "../../packages/fusion-read/src/clankerRegistration";
import { indexedVault } from "../../packages/fusion-read/src/indexDeployment";
import { verifyVaultWiring } from "../../packages/fusion-read/src/vaultWiring";
import { verifyWalletFork, walletDeployment, type Deployment, type WalletFork } from "./wallet-fork.cts";

export type OperationSettings = WalletFork & {
  profile: "dev" | "stage";
  scopeId: string;
  generationId: string;
};
export const gasLimit = 2_000_000n;
const unavailable = err("FORK_UNAVAILABLE" as const);

export async function checkIdentity(
  settings: OperationSettings,
  expected: ForkProfile,
  port: number,
  provider: JsonRpcProvider,
  signal: AbortSignal,
): Promise<Result<Deployment, "FORK_UNAVAILABLE">> {
  const deployment = await walletDeployment(settings, signal);
  if (deployment.kind === "error") return unavailable;
  const { manifest } = deployment.value.runtime;
  const fork = await verifyWalletFork(port, deployment.value, signal);
  const active = indexedVault(manifest);
  if (fork.kind === "error" || !active) return unavailable;
  const head = await provider.getBlock("latest");
  if (!head?.hash || head.number < manifest.deploymentBlock) return unavailable;
  const actual: ForkProfile = {
    ...(active.routePolicyVersion === 2 && { policy: active.routePolicyVersion }),
    profile: settings.profile,
    chainId: 31337,
    scopeId: settings.scopeId,
    generationId: settings.generationId,
    runtimeGeneration: fork.value.generation,
    pinNumber: settings.pin.blockNumber,
    pinHash: settings.pin.blockHash,
    instanceId: fork.value.instance,
    deploymentHash: fork.value.deploymentHash,
    factory: manifest.contracts.factory.toLowerCase(),
    executor: manifest.contracts.executor.toLowerCase(),
    headHash: head.hash,
  };
  return isDeepStrictEqual(actual, expected) ? deployment : unavailable;
}

// solc 0.8.39, via IR, Cancun, 200 runs. Bind both the CREATE input and
// live code. Restore only verified constructor words at the compiler's
// immutableReferences offsets before comparing to the deployedBytecode hash.
const implementations = {
  1: {
    creationHash: "0x96ec30fb7cd1d9d0ed4755dd1fac0d9cdbeda7965c3178d41a273c45da0e1974",
    runtimeHash: "0x13371c726d836502e6f6f61f31f4bcb8f7c29c22f1263fb06c55a1d5f56b2f59",
    settlement: [763, 1651, 2010, 2168, 2732, 7636, 7765, 7817, 8014, 8109, 8204, 9036, 9200, 12055, 19451],
    stocks: [226, 874, 7872, 18103, 18344],
    market: [494, 1381, 2214, 2594, 3337, 3472, 3899, 4034, 7437, 8510, 9246, 14981, 18389],
    factory: [298, 6830, 17041],
    hook: [2663, 16243, 16943, 19604],
    verifier: [2976, 7302],
  },
  2: {
    creationHash: "0x4b9539e00caf68641c179ba4bc9f672358b6116e80d5c5f8611bbba5e9559967",
    runtimeHash: "0xc6b45034f90c4c562065182e44f3ff2804df16d01024e05cd93b8c43720f1e11",
    settlement: [837, 1849, 2213, 2376, 2942, 7938, 8071, 8123, 8323, 8418, 8513, 9476, 9640, 12493, 20056],
    stocks: [226, 947, 8178, 18708, 18949],
    market: [444, 563, 1431, 1739, 2423, 2804, 3547, 3682, 4109, 4244, 7620, 7737, 8794, 9080, 9686, 15419, 18994],
    factory: [298, 7062, 17479],
    hook: [2873, 16681, 17381, 20209],
    verifier: [3186, 7534],
  },
} as const;
function localExecutor(input: string, code: string, usdc: string, policy: 1 | 2): boolean {
  const offsets = implementations[policy];
  const args = input.slice(-5 * 64);
  if (input.length <= 5 * 64 + 2 || keccak256(input.slice(0, -5 * 64)) !== offsets.creationHash) return false;
  const types = Array<string>(5).fill("address");
  const coder = AbiCoder.defaultAbiCoder();
  const decoded = coder.decode(types, "0x" + args);
  const { 1: stocks, 2: market } = decoded;
  if (coder.encode(types, [usdc, stocks, market, BASE_FACTORY, localVerifier]) !== "0x" + args) return false;
  const bytes = getBytes(code);
  function immutable(address: string, offsets: readonly number[]) {
    const word = Buffer.from(getBytes(zeroPadValue(address, 32)));
    for (const start of offsets) {
      if (!word.equals(bytes.subarray(start, start + 32))) return false;
      bytes.fill(0, start, start + 32);
    }
    return true;
  }
  return (
    immutable(usdc, offsets.settlement) &&
    immutable(stocks, offsets.stocks) &&
    immutable(market, offsets.market) &&
    immutable(BASE_FACTORY, offsets.factory) &&
    immutable(BASE_HOOK, offsets.hook) &&
    immutable(localVerifier, offsets.verifier) &&
    keccak256(bytes) === offsets.runtimeHash
  );
}

export async function verifierCapability(provider: JsonRpcProvider, deployment: Deployment, expected: ForkProfile) {
  const manifest = indexedVault(deployment.runtime.manifest);
  const anchor = deployment.executorReceipt;
  if (!manifest || !anchor || anchor.blockNumber <= expected.pinNumber || anchor.blockNumber > manifest.deploymentBlock)
    return unavailable;
  const [head, block, receipt, tx, accounts] = await Promise.all([
    provider.getBlock("latest"),
    provider.getBlock(anchor.blockNumber),
    provider.getTransactionReceipt(anchor.hash),
    provider.getTransaction(anchor.hash),
    provider.listAccounts(),
  ]);
  const signer = accounts[16];
  if (
    head?.hash !== expected.headHash ||
    block?.hash !== anchor.blockHash ||
    !signer ||
    signer.address.toLowerCase() !== localVerifier ||
    !receipt ||
    receipt.hash !== anchor.hash ||
    receipt.blockNumber !== anchor.blockNumber ||
    receipt.blockHash !== anchor.blockHash ||
    receipt.status !== 1 ||
    receipt.contractAddress?.toLowerCase() !== expected.executor ||
    !tx ||
    tx.hash !== anchor.hash ||
    tx.to !== null ||
    tx.blockHash !== anchor.blockHash ||
    tx.blockNumber !== anchor.blockNumber ||
    tx.index !== receipt.index ||
    tx.chainId !== 31337n
  )
    return unavailable;
  const [code, balance, nonce, pending, fees] = await Promise.all([
    provider.getCode(expected.executor, head.number),
    provider.getBalance(localVerifier, head.number),
    provider.getTransactionCount(localVerifier, head.number),
    provider.getTransactionCount(localVerifier, "pending"),
    provider.getFeeData(),
  ]);
  if (
    !localExecutor(tx.data, code, manifest.settlementToken, manifest.routePolicyVersion) ||
    !fees.gasPrice ||
    balance < gasLimit * fees.gasPrice ||
    nonce !== pending
  )
    return unavailable;
  await verifyVaultWiring(provider, manifest, head.number);
  if ((await provider.getBlock("latest"))?.hash !== expected.headHash) return unavailable;
  return ok({ signer, gasPrice: fees.gasPrice, nonce, block: head.number });
}
