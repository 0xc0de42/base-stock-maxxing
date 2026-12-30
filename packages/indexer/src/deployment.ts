import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  createPublicClient,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  size,
  slice,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { z } from "zod";
import type { IndexerSettings } from "../settings.js";
import { blockHash, type LocalSource } from "./sources.js";

export type Head = { number: bigint; hash: Hash };
export type LocalSettings = Extract<IndexerSettings, { mode: "local" }>;
export type DeploymentFailure = {
  code:
    | "FACTORY_DEPLOYMENT_MISMATCH"
    | "FACTORY_ANCHOR_MISMATCH"
    | "UNSUPPORTED_FACTORY"
    | "UNSUPPORTED_EXECUTOR"
    | "FACTORY_UNAVAILABLE"
    | "FORK_IDENTITY_MISMATCH"
    | "BINDING_HEAD_CHANGED";
};

export const factoryAbi = parseAbi([
  "function executionVersion() view returns (uint256)",
  "function issuanceModel() view returns (string)",
  "function implementation() view returns (address)",
  "function executor() view returns (address)",
  "function settlementToken() view returns (address)",
  "function protocolRecipient() view returns (address)",
  "function vaultOf(address) view returns (address)",
  "function predictVault(address,bytes32) view returns (address)",
]);

const policyAbi = parseAbi([
  "function routePolicyVersion() view returns (uint256)",
  "function verifier() view returns (address)",
  "function settlementToken() view returns (address)",
]);

// The Ponder client defaults to event height. Use the same local read-only
// endpoint with EIP-1898 selectors for immutable bindings, including rebuilds.
export function bindingClient(url: string) {
  return createPublicClient({
    transport: http(url, { timeout: 10_000, retryCount: 0 }),
    cacheTime: 0,
    ccipRead: false,
  });
}
export type BindingClient = ReturnType<typeof bindingClient>;

export function cloneCode(implementation: Address): string {
  return "0x363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
}

export async function canonical(client: BindingClient, head: Head, origin: Head): Promise<boolean> {
  if (head.number < origin.number) return false;
  const [event, binding] = await Promise.all([
    client.getBlock({ blockNumber: origin.number }),
    client.getBlock({ blockNumber: head.number }),
  ]);
  return event.hash === origin.hash && binding.hash === head.hash;
}

const metadata = z.object({
  chainId: z.literal(31337),
  instanceId: blockHash,
  forkedNetwork: z.object({ forkBlockNumber: z.int().nonnegative() }).nullable(),
});

async function validIdentity(settings: LocalSettings, client: BindingClient): Promise<boolean> {
  const local = http(settings.rpcUrl, { timeout: 5_000, retryCount: 0 })({});
  const response: unknown = await local.request({ method: "anvil_metadata", params: [] });
  const parsed = metadata.safeParse(response);
  if (!parsed.success) return false;
  if (settings.pin.kind === "none") return parsed.data.forkedNetwork === null;
  const pin = settings.pin.value;
  return (
    parsed.data.forkedNetwork?.forkBlockNumber === pin.blockNumber &&
    parsed.data.instanceId === pin.instance &&
    (await client.getBlock({ blockNumber: BigInt(pin.blockNumber) })).hash === pin.blockHash
  );
}

async function verifyCreate(
  client: BindingClient,
  source: { deploymentBlock: number; anchorHash: Hash },
  address: Address,
): Promise<Result<Hex, DeploymentFailure>> {
  const block = await client.getBlock({ blockNumber: BigInt(source.deploymentBlock), includeTransactions: true });
  if (block.hash !== source.anchorHash || block.number !== BigInt(source.deploymentBlock))
    return err({ code: "FACTORY_ANCHOR_MISMATCH" });
  const deploy = block.transactions.find(
    (tx) => tx.to === null && isAddressEqual(getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) }), address),
  );
  if (!deploy) return err({ code: "FACTORY_DEPLOYMENT_MISMATCH" });
  const receipt = await client.getTransactionReceipt({ hash: deploy.hash });
  if (
    receipt.status !== "success" ||
    receipt.blockHash !== block.hash ||
    receipt.blockNumber !== block.number ||
    receipt.transactionHash !== deploy.hash ||
    receipt.transactionIndex !== deploy.transactionIndex ||
    receipt.contractAddress?.toLowerCase() !== address ||
    block.transactions[receipt.transactionIndex]?.hash !== deploy.hash
  )
    return err({ code: "FACTORY_DEPLOYMENT_MISMATCH" });
  return ok(deploy.input);
}

// Reviewed creationCodeHash from contracts/dist/manifest.json. The constructor
// has five static address words. Runtime bytecode additionally binds its
// immutable addresses and is checked against the approved deployment below.
const policyOneCodeHash = "0x96ec30fb7cd1d9d0ed4755dd1fac0d9cdbeda7965c3178d41a273c45da0e1974";

const policyTwoCodeHash = "0x4b9539e00caf68641c179ba4bc9f672358b6116e80d5c5f8611bbba5e9559967";

export async function verifyDeployment(
  client: BindingClient,
  head: Head,
  source: LocalSource,
): Promise<Result<void, DeploymentFailure>> {
  const { factory, implementation, executor } = source.contracts;
  const creation = await verifyCreate(client, source, factory);
  if (creation.kind === "error") return creation;
  const fixed = { blockHash: head.hash, requireCanonical: true } as const;
  const contract = { ...fixed, address: factory, abi: factoryAbi };
  const [version, target, execution, token, hashes] = await Promise.all([
    client.readContract({ ...contract, functionName: "executionVersion" }),
    client.readContract({ ...contract, functionName: "implementation" }),
    client.readContract({ ...contract, functionName: "executor" }),
    client.readContract({ ...contract, functionName: "settlementToken" }),
    Promise.all(
      (["factory", "implementation", "executor"] as const).map(async (name) => {
        const code = await client.getCode({ ...fixed, address: source.contracts[name] });
        return code && keccak256(code) === source.codeHashes[name];
      }),
    ),
  ]);
  if (
    version !== BigInt(source.executionVersion) ||
    !isAddressEqual(target, implementation) ||
    !isAddressEqual(execution, executor) ||
    !isAddressEqual(token, source.settlementToken) ||
    !hashes.every(Boolean)
  ) {
    return err({ code: "UNSUPPORTED_FACTORY" });
  }
  if (
    source.issuanceModel !== "native" &&
    (await client.readContract({ ...contract, functionName: "issuanceModel" })) !== source.issuanceModel
  )
    return err({ code: "UNSUPPORTED_FACTORY" });
  if (source.issuanceModel === "clanker-vault" && source.routePolicyVersion !== undefined) {
    const policy = { ...fixed, address: executor, abi: policyAbi };
    const [routePolicy, verifier, currency] = await Promise.all([
      client.readContract({ ...policy, functionName: "routePolicyVersion" }),
      client.readContract({ ...policy, functionName: "verifier" }),
      client.readContract({ ...policy, functionName: "settlementToken" }),
    ]);
    if (routePolicy !== BigInt(source.routePolicyVersion) || verifier === zeroAddress || currency !== token)
      return err({ code: "UNSUPPORTED_FACTORY" });
    if (source.executorDeployment) {
      const deployment = await verifyCreate(client, source.executorDeployment, executor);
      if (deployment.kind === "error") return deployment;
      const codeSize = size(deployment.value) - 5 * 32;
      if (
        codeSize <= 0 ||
        keccak256(slice(deployment.value, 0, codeSize)) !==
          (source.routePolicyVersion === 2 ? policyTwoCodeHash : policyOneCodeHash) ||
        !isAddressEqual(verifier, source.executorDeployment.verifier)
      )
        return err({ code: "UNSUPPORTED_EXECUTOR" });
    }
  }
  if (!(await canonical(client, head, { number: BigInt(source.deploymentBlock), hash: source.anchorHash })))
    return err({ code: "BINDING_HEAD_CHANGED" });
  return ok(undefined);
}

// Check every source on restart, even if Ponder resumes beyond its start block.
export async function verifySources(settings: LocalSettings): Promise<Result<Head, DeploymentFailure>> {
  const client = bindingClient(settings.rpcUrl);
  try {
    if (!(await validIdentity(settings, client))) return err({ code: "FORK_IDENTITY_MISMATCH" });
    const { number, hash } = await client.getBlock();
    const head = { number, hash };
    for (const source of settings.sources) {
      const checked = await verifyDeployment(client, head, source);
      if (checked.kind === "error") return checked;
    }
    return ok(head);
  } catch {
    return err({ code: "FACTORY_UNAVAILABLE" });
  }
}
