import type { RouteStatus } from "@fusion/catalog-contracts";
import { receiptStorage, type Submitted } from "./fork-ops-receipt.cts";
import { Contract, Interface, Transaction, ZeroHash, id, zeroPadValue, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { contractReverted } from "../../backend/src/catalog/trading-routes/revert";
import { localVerifier, type RegistrationEvidence } from "../../packages/catalog-contracts/src/fork-operations.js";
import { BASE_FACTORY } from "../../packages/fusion-read/src/clankerRegistration";
import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi";
import { checkIdentity, gasLimit, verifierCapability, type OperationSettings } from "./fork-ops-identity.cts";
import { savedRoute, verifyLaunch } from "./fork-ops-route.cts";
import type { Deployment } from "./wallet-fork.cts";
import { queuedRpc } from "./wallet-transport.cts";

const policy = new Interface([
  "function routeDigest(address) view returns(bytes32)",
  "function assetKind(address) view returns(uint8)",
  "function registerRoute(address,address," + ROUTE_TUPLE + ",uint256,uint256)",
]);
const registered = id("RouteRegistered(address,address,bytes32,uint256)");
const unsupported = { status: "unavailable", reason: "UNSUPPORTED_POOL" } as const;
const uncertain = { status: "retry", reason: "RPC_FAILURE" } as const;
const disabled = { status: "unavailable", reason: "REGISTRATION_DISABLED" } as const;
const stale = { status: "retry", reason: "BLOCK_REPLACED", submission: "not_attempted" } as const;

function fresh(evidence: RegistrationEvidence) {
  const remaining = evidence.expiresAtMs - Date.now();
  return remaining > 0 && remaining <= 120_000;
}

async function state(provider: JsonRpcProvider, executor: string, token: string, blockTag: number) {
  const contract = new Contract(executor, policy, provider);
  const [kind, digest] = await Promise.all([
    contract.assetKind(token, { blockTag }),
    contract.routeDigest(token, { blockTag }),
  ]);
  return { kind, digest };
}

async function reconcile(provider: JsonRpcProvider, tx: Submitted): Promise<RouteStatus> {
  const receipt = await provider.getTransactionReceipt(tx.hash);
  if (
    !receipt ||
    receipt.hash !== tx.hash ||
    receipt.from.toLowerCase() !== localVerifier ||
    receipt.to?.toLowerCase() !== tx.executor
  )
    return uncertain;
  const { blockNumber, blockHash } = receipt;
  // With pruned state the receipt and event survive longer than the EVM
  // snapshot. The verified executor is append-only, so check its current
  // digest and require both the receipt block and that head to be canonical.
  const head = await provider.getBlock("latest");
  if (!head?.hash || head.number < blockNumber) return uncertain;
  const current = await state(provider, tx.executor, tx.token, head.number);
  const block = await provider.getBlock(blockNumber);
  if (
    block?.hash !== blockHash ||
    block.transactions[receipt.index] !== tx.hash ||
    (await provider.getBlock("latest"))?.hash !== head.hash
  )
    return uncertain;
  if (receipt.status === 0 && current.kind === 0n && current.digest === ZeroHash) return unsupported;
  if (receipt.status !== 1 || current.digest !== tx.digest || current.kind !== tx.kind) return uncertain;
  const logs = receipt.logs.filter(
    (entry) => entry.address.toLowerCase() === tx.executor && entry.topics[0] === registered,
  );
  const [event] = logs;
  if (
    logs.length !== 1 ||
    event.removed ||
    event.transactionHash !== tx.hash ||
    event.blockHash !== blockHash ||
    event.topics.length !== 4 ||
    event.topics[1] !== zeroPadValue(tx.token, 32) ||
    event.topics[2] !== zeroPadValue(tx.issuer, 32) ||
    event.topics[3] !== tx.digest ||
    !/^0x[0-9a-f]{64}$/.test(event.data) ||
    (tx.positionId !== "0" && BigInt(event.data) !== BigInt(tx.positionId)) ||
    (tx.issuer === BASE_FACTORY.toLowerCase()) !== (BigInt(event.data) === 0n)
  )
    return uncertain;
  return { status: "ready", block: blockNumber, hash: blockHash };
}

// This state belongs to the sole signer and is accessed only while holding
// the queue's exclusive barrier. Retain the transaction identity, never the
// signed bytes or a command to replay. Missing or conflicting proof blocks
// new sends until read-only reconciliation succeeds.
export function registrationSigner(directory: string) {
  const receipts = receiptStorage(directory);
  async function settled(provider: JsonRpcProvider) {
    const pending = await receipts.load();
    if (pending.kind === "error") return false;
    if (pending.value.kind === "none") return true;
    const status = await reconcile(provider, pending.value.value);
    if (status.status === "retry") return false;
    return (await receipts.clear()).kind === "ok";
  }
  async function register(
    settings: OperationSettings,
    deployment: Deployment,
    evidence: RegistrationEvidence,
    provider: JsonRpcProvider,
    port: number,
    signal: AbortSignal,
  ): Promise<RouteStatus> {
    const { fork, token, issuer, digest, positionId } = evidence;
    if (!fresh(evidence)) return stale;
    const route = savedRoute(evidence);
    if (route.kind === "error") return unsupported;
    if (!(await settled(provider))) return uncertain;
    const capability = await verifierCapability(provider, deployment, fork);
    if (capability.kind === "error") return disabled;
    const { signer, nonce, gasPrice, block } = capability.value;
    const current = await state(provider, fork.executor, token, block);
    const kind = issuer === BASE_FACTORY.toLowerCase() && route.value.v4.length === 1 ? 2n : 3n;
    if (current.kind !== 0n && (current.kind !== kind || current.digest !== digest)) return unsupported;
    const launch = await verifyLaunch(provider, evidence, settings.backfillHours);
    if (launch.kind === "error") {
      const reason = launch.error;
      return reason === "INDEXING" || reason === "BLOCK_REPLACED"
        ? { status: "retry", reason, submission: "not_attempted" }
        : { status: "unavailable", reason };
    }
    if (!fresh(evidence) || signal.aborted) return stale;
    if (current.kind === kind) return { status: "ready", block, hash: fork.headHash };
    if (current.digest !== ZeroHash) return unsupported;
    const next = await provider.getBlock("pending");
    if (!next || next.parentHash !== fork.headHash) return stale;
    const data = policy.encodeFunctionData("registerRoute", [
      token,
      issuer,
      route.value,
      positionId,
      next.timestamp + 300,
    ]);
    const tx = { to: fork.executor, data, gasLimit, type: 0, chainId: 31337, gasPrice, nonce, value: 0 };
    try {
      await provider.call({ ...tx, from: localVerifier, blockTag: "pending" });
    } catch (cause) {
      return contractReverted(cause) ? unsupported : { ...uncertain, submission: "not_attempted" };
    }
    const raw = await signer.signTransaction(tx);
    const signed = Transaction.from(raw);
    if (
      !signed.hash ||
      !signed.isSigned() ||
      signed.from?.toLowerCase() !== localVerifier ||
      signed.unsignedSerialized !== Transaction.from(tx).unsignedSerialized
    )
      return disabled;
    const check = await checkIdentity(settings, fork, port, provider, signal);
    if (check.kind === "error" || !fresh(evidence) || signal.aborted) return stale;
    const repeated = await verifyLaunch(provider, evidence, settings.backfillHours);
    if (
      repeated.kind === "error" ||
      (await provider.getBlock("latest"))?.hash !== fork.headHash ||
      !fresh(evidence) ||
      signal.aborted
    )
      return stale;

    const submitted: Submitted = {
      hash: signed.hash,
      executor: fork.executor,
      token,
      issuer,
      digest,
      kind,
      positionId,
    };
    if ((await receipts.reserve(submitted)).kind === "error") return disabled;
    if (!fresh(evidence) || signal.aborted) {
      return (await receipts.clear()).kind === "ok" ? stale : disabled;
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });
    const response = await queuedRpc(port, body, AbortSignal.timeout(30_000));
    const ack = z.strictObject({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.literal(submitted.hash) });
    if (response.kind === "error" || !ack.safeParse(response.value.parsed).success) return uncertain;
    const status = await reconcile(provider, submitted);
    if (status.status !== "retry" && (await receipts.clear()).kind === "error") return uncertain;
    return status;
  }
  return { register, settled };
}
