import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { addressSchema, err, hashSchema, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { parseBasePin, type BasePin } from "../../packages/fusion-read/src/baseFork";
import { decodeRuntime, publicRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime";
import { queuedRpc, readRuntime, type RuntimeFailure } from "./wallet-transport.cts";

export interface WalletFork {
  pin: BasePin;
  pinFile: string;
  deploymentFile: string;
  runtimeSocket: string;
}

const hash = hashSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
const receipt = z.object({
  blockNumber: z.int().positive(),
  blockHash: hash,
  address: addressSchema.toLowerCase(),
  hash,
});
const evidence = z.object({ receipts: z.array(receipt), fork: z.unknown(), instance: hash.optional() });
export interface Deployment {
  runtime: PublicRuntime;
  savedInstance?: string;
  anchorHash: string;
  factoryReceipt: z.output<typeof receipt>;
  executorReceipt?: z.output<typeof receipt>;
}
export interface WalletBinding {
  generation: string;
  instance: string;
  deploymentHash: string;
}

const unavailable = err("FORK_UNAVAILABLE" as const);

// The API publishes no private receipts, account data or raw node metadata.
// Bind its generation to the launcher's own pin and local deployment file.
export async function walletDeployment(
  fork: WalletFork,
  signal: AbortSignal,
): Promise<Result<Deployment, RuntimeFailure>> {
  const response = await readRuntime(fork.runtimeSocket, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  if (response.kind === "error") return response;
  const runtime = decodeRuntime(response.value);
  if (runtime.kind === "error" || !isDeepStrictEqual(fork.pin, runtime.value.pin)) return unavailable;
  let raw: unknown;
  try {
    const pin = parseBasePin(JSON.parse(await readFile(fork.pinFile, { encoding: "utf8", signal })));
    if (pin.kind === "error" || !isDeepStrictEqual(fork.pin, pin.value)) return unavailable;
    raw = JSON.parse(await readFile(fork.deploymentFile, { encoding: "utf8", signal }));
  } catch {
    return unavailable;
  }
  const files = publicRuntime(fork.pin, raw);
  const saved = evidence.safeParse(raw);
  if (files.kind === "error" || files.value.generation !== runtime.value.generation || !saved.success)
    return unavailable;
  const pin = parseBasePin(saved.data.fork);
  if (pin.kind === "error" || !isDeepStrictEqual(pin.value, fork.pin)) return unavailable;
  const { manifest } = runtime.value;
  const anchor = saved.data.receipts.find((r) => r.blockNumber === manifest.deploymentBlock);
  const factoryReceipt = saved.data.receipts.find((r) => r.address === manifest.contracts.factory.toLowerCase());
  if (!anchor || !factoryReceipt || factoryReceipt.blockNumber < manifest.deploymentBlock) return unavailable;
  if (
    manifest.executionVersion === 5 &&
    (manifest.routePolicyVersion === undefined ||
      factoryReceipt.blockNumber !== manifest.deploymentBlock ||
      factoryReceipt.blockHash !== anchor.blockHash)
  )
    return unavailable;
  return ok({
    runtime: runtime.value,
    savedInstance: saved.data.instance,
    anchorHash: anchor.blockHash,
    factoryReceipt,
    executorReceipt: saved.data.receipts.find((r) => r.address === manifest.contracts.executor.toLowerCase()),
  });
}

const hex = (block: number) => "0x" + block.toString(16);
const replies = z.array(
  z.object({ jsonrpc: z.literal("2.0"), id: z.int(), result: z.unknown(), error: z.never().optional() }),
);
const metadata = z.object({
  chainId: z.literal(31337),
  instanceId: hash,
  forkedNetwork: z.object({ forkBlockNumber: z.int().positive(), forkBlockHash: hash.optional() }),
});
const code = z.string().regex(/^0x(?:[0-9a-f]{2})+$/i);

// This batch only runs within the private queue. It checks retained blocks
// and receipts plus current code, so a pruned fork needs no historical state.
export async function verifyWalletFork(
  port: number,
  deployment: Deployment,
  signal: AbortSignal,
): Promise<Result<WalletBinding, "FORK_UNAVAILABLE">> {
  const {
    runtime: { pin, manifest, generation },
    anchorHash,
    factoryReceipt,
  } = deployment;
  const checks: Array<{ method: string; params: unknown[]; schema: z.ZodType }> = [];
  function check(method: string, params: unknown[], schema: z.ZodType) {
    return checks.push({ method, params, schema }) - 1;
  }
  function block(number: number, expected: z.ZodType) {
    check("eth_getBlockByNumber", [hex(number), false], z.object({ number: z.literal(hex(number)), hash: expected }));
  }
  check("eth_chainId", [], z.literal("0x7a69"));
  const metaId = check("anvil_metadata", [], metadata);
  block(pin.blockNumber, z.literal(pin.blockHash));
  block(manifest.deploymentBlock, z.literal(anchorHash));
  if (factoryReceipt.blockNumber !== manifest.deploymentBlock)
    block(factoryReceipt.blockNumber, z.literal(factoryReceipt.blockHash));
  check(
    "eth_getTransactionReceipt",
    [factoryReceipt.hash],
    z.object({
      status: z.literal("0x1"),
      contractAddress: addressSchema.toLowerCase().pipe(z.literal(factoryReceipt.address)),
      transactionHash: z.literal(factoryReceipt.hash),
      blockNumber: z.literal(hex(factoryReceipt.blockNumber)),
      blockHash: z.literal(factoryReceipt.blockHash),
    }),
  );
  const targets =
    manifest.executionVersion === 2
      ? [manifest]
      : [manifest, ...(manifest.previousVaultDeployments ?? []), manifest.previousIndexDeployment];
  for (const target of targets) {
    if (!target) continue;
    if (target !== manifest) block(target.deploymentBlock, hash);
    for (const address of Object.values(target.contracts)) check("eth_getCode", [address, "latest"], code);
    if (target.executionVersion === 5 && target.preview) check("eth_getCode", [target.preview, "latest"], code);
  }
  const body = JSON.stringify(checks.map(({ method, params }, id) => ({ jsonrpc: "2.0", id, method, params })));
  const result = await queuedRpc(port, body, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  if (result.kind === "error") return unavailable;
  const parsed = replies.safeParse(result.value.parsed);
  if (!parsed.success || parsed.data.length !== checks.length) return unavailable;
  const values = new Map(parsed.data.map((r) => [r.id, r.result]));
  if (checks.some(({ schema }, id) => !schema.safeParse(values.get(id)).success)) return unavailable;
  const meta = metadata.safeParse(values.get(metaId));
  if (
    !meta.success ||
    meta.data.forkedNetwork.forkBlockNumber !== pin.blockNumber ||
    (meta.data.forkedNetwork.forkBlockHash !== undefined && meta.data.forkedNetwork.forkBlockHash !== pin.blockHash) ||
    (deployment.savedInstance !== undefined && deployment.savedInstance !== meta.data.instanceId)
  )
    return unavailable;
  // Saved chains can restart with a new instance and no ID in the manifest.
  // Freeze the verified ID for the lifetime of this launcher.
  return ok({ generation, instance: meta.data.instanceId, deploymentHash: anchorHash });
}
