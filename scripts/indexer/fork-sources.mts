import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  BaseError,
  createPublicClient,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  type Address,
  type Hash,
} from "viem";
import { z } from "zod";
import type { ReadDeployment } from "../../backend/src/assets/deployment.js";
import { localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { parseBasePin, type BasePin } from "../../packages/fusion-read/src/baseFork.js";
import type { IndexedVaultDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { approvedPreviewHash } from "../../packages/fusion-read/src/vaultWiring.js";
import { multicall3, type Fetcher } from "../../packages/indexer/reader/verification.js";
import {
  verifyDeployment,
  type BindingClient,
  type DeploymentFailure,
  type Head,
} from "../../packages/indexer/src/deployment.js";
import { blockHash, contractAddress, localSources, type LocalSource } from "../../packages/indexer/src/sources.js";
import { privateQueue } from "./binding.mjs";

const receipt = z.object({
  blockNumber: z.int().positive(),
  blockHash,
  hash: blockHash,
  address: contractAddress,
});
const evidence = z.object({
  fork: z.unknown(),
  instance: blockHash.optional(),
  receipts: z.array(receipt).min(2).max(32),
});
const metadata = z.object({
  chainId: z.literal(31337),
  instanceId: blockHash,
  forkedNetwork: z.object({ forkBlockNumber: z.int().positive(), forkBlockHash: blockHash.optional() }),
});
const previewAbi = parseAbi(["function factory() view returns (address)", "function funder() view returns (address)"]);
const multicallAbi = parseAbi(["function getChainId() view returns (uint256)"]);

export type ForkError =
  | DeploymentFailure
  | {
      code:
        "FORK_UNAVAILABLE" | "RECEIPT_MISMATCH" | "MISSING_RUNTIME_CODE" | "PREVIEW_MISMATCH" | "MULTICALL_MISMATCH";
    };
interface VerifiedSources {
  pin: { blockNumber: number; blockHash: string; instance: Hash };
  multicallCodeHash: Hash;
  settlementCodeHash: Hash;
  preview: { address: string; codeHash: Hash };
  sources: LocalSource[];
}
const mismatch = err({ code: "FORK_IDENTITY_MISMATCH" } as const);
const invalidReceipt = err({ code: "RECEIPT_MISMATCH" } as const);
const absent = err({ code: "MISSING_RUNTIME_CODE" } as const);

async function validReceipts(client: BindingClient, saved: z.output<typeof evidence>, pin: BasePin, head: Head) {
  if (new Set(saved.receipts.map((r) => r.address)).size !== saved.receipts.length) return false;
  for (const expected of saved.receipts) {
    if (expected.blockNumber <= pin.blockNumber || BigInt(expected.blockNumber) > head.number) return false;
    const tx = await client.getTransactionReceipt({ hash: expected.hash });
    const block = await client.getBlock({ blockNumber: BigInt(expected.blockNumber) });
    if (
      tx.status !== "success" ||
      tx.contractAddress?.toLowerCase() !== expected.address ||
      tx.transactionHash !== expected.hash ||
      tx.blockHash !== expected.blockHash ||
      tx.blockNumber !== BigInt(expected.blockNumber) ||
      block.number !== tx.blockNumber ||
      block.hash !== tx.blockHash ||
      block.transactions[tx.transactionIndex] !== tx.transactionHash
    )
      return false;
  }
  return true;
}

// The V2 and native importers record the first deployment in a sequence of
// two or six contracts. Retained transactions locate the actual factory. Its
// creation receipt is authenticated independently by verifyDeployment.
async function factoryAnchor(client: BindingClient, entry: ReadDeployment, head: Head) {
  const { deploymentBlock, contracts } = entry.manifest;
  const blocks = entry.kind === "native" ? 6 : entry.manifest.executionVersion === 2 ? 2 : 1;
  for (let offset = 0; offset < blocks; offset++) {
    const number = BigInt(deploymentBlock) + BigInt(offset);
    if (number > head.number) break;
    const block = await client.getBlock({ blockNumber: number, includeTransactions: true });
    if (block.number !== number) break;
    const creates = (address: Address) =>
      block.transactions.some(
        (tx) =>
          tx.to === null && isAddressEqual(getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) }), address),
      );
    if (creates(contracts.factory)) return ok({ deploymentBlock: Number(number), anchorHash: block.hash });
    if (offset === 0 && !creates(entry.kind === "native" ? entry.manifest.contracts.inventory : contracts.executor))
      break;
  }
  return invalidReceipt;
}

async function digest(client: BindingClient, head: Head, address: Address) {
  const code = await client.getCode({ address, blockHash: head.hash, requireCanonical: true });
  return code && code !== "0x" ? keccak256(code) : undefined;
}

async function source(
  client: BindingClient,
  entry: ReadDeployment,
  head: Head,
  executorDeployment?: z.output<typeof receipt>,
) {
  const anchor = await factoryAnchor(client, entry, head);
  if (anchor.kind === "error") return anchor;
  const {
    chainId,
    settlementToken,
    contracts: { factory, implementation, executor },
  } = entry.manifest;
  const [a, b, c] = await Promise.all([
    digest(client, head, factory),
    digest(client, head, implementation),
    digest(client, head, executor),
  ]);
  if (!a || !b || !c) return absent;
  const policy =
    entry.kind === "deposit" && entry.manifest.executionVersion === 5 ? entry.manifest.routePolicyVersion : undefined;
  return ok({
    ...anchor.value,
    chainId,
    settlementToken,
    contracts: { factory, implementation, executor },
    issuanceModel: entry.kind === "native" ? "native" : entry.manifest.issuanceModel,
    executionVersion: entry.manifest.executionVersion,
    codeHashes: { factory: a, implementation: b, executor: c },
    ...(policy && { routePolicyVersion: policy }),
    ...(executorDeployment && {
      executorDeployment: {
        deploymentBlock: executorDeployment.blockNumber,
        anchorHash: executorDeployment.blockHash,
        verifier: localVerifier,
      },
    }),
  });
}

export async function verifyFork(
  pin: BasePin,
  active: IndexedVaultDeployment,
  raw: unknown,
  deployments: ReadDeployment[],
  fetchFn: Fetcher,
): Promise<Result<VerifiedSources, ForkError>> {
  const saved = evidence.safeParse(raw);
  if (!saved.success) return invalidReceipt;
  const fromFile = parseBasePin(saved.data.fork);
  if (
    fromFile.kind === "error" ||
    fromFile.value.blockHash !== pin.blockHash ||
    fromFile.value.blockNumber !== pin.blockNumber
  )
    return mismatch;
  const factory = saved.data.receipts.find((r) => r.address === active.contracts.factory.toLowerCase());
  const executor = saved.data.receipts.find((r) => r.address === active.contracts.executor.toLowerCase());
  if (
    !factory ||
    !executor ||
    factory.blockNumber !== active.deploymentBlock ||
    executor.blockNumber > factory.blockNumber
  )
    return invalidReceipt;
  const transport = http(privateQueue, {
    fetchFn,
    fetchOptions: { redirect: "error", credentials: "omit" },
    methods: {
      include: [
        "anvil_metadata",
        "eth_chainId",
        "eth_getBlockByNumber",
        "eth_getTransactionReceipt",
        "eth_call",
        "eth_getCode",
      ],
    },
    timeout: 5000,
    maxResponseBodySize: 1_048_576,
    retryCount: 0,
  });
  const client: BindingClient = createPublicClient({ transport, cacheTime: 0, ccipRead: false });
  const rpc = transport({});
  async function instance() {
    const result = metadata.safeParse(await rpc.request({ method: "anvil_metadata", params: [] }));
    if (!result.success || (await client.getChainId()) !== 31337) return undefined;
    const { instanceId, forkedNetwork } = result.data;
    if (
      forkedNetwork.forkBlockNumber !== pin.blockNumber ||
      (forkedNetwork.forkBlockHash !== undefined && forkedNetwork.forkBlockHash !== pin.blockHash)
    )
      return undefined;
    const anchor = await client.getBlock({ blockNumber: BigInt(pin.blockNumber) });
    return anchor.number === BigInt(pin.blockNumber) && anchor.hash === pin.blockHash ? instanceId : undefined;
  }

  try {
    const identity = await instance();
    if (!identity || (saved.data.instance && saved.data.instance !== identity)) return mismatch;
    const head = await client.getBlock();
    if (!(await validReceipts(client, saved.data, pin, head))) return invalidReceipt;
    const entries = [];
    for (const entry of deployments) {
      if (entry.manifest.chainId !== 31337 || entry.manifest.deploymentBlock <= pin.blockNumber) return mismatch;
      const result = await source(client, entry, head, entries.length === 0 ? executor : undefined);
      if (result.kind === "error") return result;
      entries.push(result.value);
    }
    const sources = localSources.safeParse(entries);
    if (!sources.success || sources.data[0].anchorHash !== factory.blockHash) return invalidReceipt;
    for (const item of sources.data) {
      const valid = await verifyDeployment(client, head, item);
      if (valid.kind === "error") return valid;
    }
    const [multicallCodeHash, settlementCodeHash, previewHash] = await Promise.all([
      digest(client, head, multicall3),
      digest(client, head, active.settlementToken),
      digest(client, head, active.preview),
    ]);
    if (!multicallCodeHash || !settlementCodeHash || !previewHash) return absent;
    const at = { blockHash: head.hash, requireCanonical: true } as const;
    if (
      (await client.readContract({ ...at, address: multicall3, abi: multicallAbi, functionName: "getChainId" })) !==
      31337n
    )
      return err({ code: "MULTICALL_MISMATCH" });
    const preview = { ...at, abi: previewAbi, address: active.preview };
    if (
      !approvedPreviewHash(previewHash) ||
      !isAddressEqual(await client.readContract({ ...preview, functionName: "factory" }), active.contracts.factory) ||
      !contractAddress.safeParse(await client.readContract({ ...preview, functionName: "funder" })).success
    )
      return err({ code: "PREVIEW_MISMATCH" });
    if ((await instance()) !== identity || (await client.getBlock({ blockNumber: head.number })).hash !== head.hash)
      return err({ code: "BINDING_HEAD_CHANGED" });
    return ok({
      sources: sources.data,
      pin: { blockNumber: pin.blockNumber, blockHash: pin.blockHash, instance: identity },
      multicallCodeHash,
      settlementCodeHash,
      preview: { address: active.preview.toLowerCase(), codeHash: previewHash },
    });
  } catch (cause) {
    if (cause instanceof BaseError) return err({ code: "FORK_UNAVAILABLE" });
    throw cause;
  }
}
