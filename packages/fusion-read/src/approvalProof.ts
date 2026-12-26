import { err, ok, type Result } from "@fusion/catalog-contracts";
import { AbiCoder, Interface, isHexString, keccak256, toQuantity } from "ethers";
import fork from "../../../contracts/config/base-fork.json";
import { STRATEGY_FACTORY_ABI, STRATEGY_ROUTES } from "./indexAbi";
import type { IndexDeployment } from "./indexDeployment";

export interface ApprovalIdentity {
  hash: string;
  sender: string;
  nonce: number;
}

interface Snapshot extends ApprovalIdentity {
  chainId: 31337;
  target: string;
  dataHash: string;
  deploymentBlock: number;
  deploymentHash: string;
  blockNumber: number;
  blockHash: string;
  nextNonce: number;
}

// Stage operators attest to observed pool contents, not a hash returned by Anvil.
export type StageRemoval = Snapshot & { status: "removed"; mode: "operator"; poolBefore: 1; poolAfter: 0 };

export type ApprovalRemoval = Snapshot & { status: "removed" } & (
  // Existing hash receipts predate the mode field.
  | { mode?: "hash"; droppedHash: string }
  | { mode: "sole-queued"; rpcResult: null; poolBefore: 1; poolAfter: 0 }
);

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const address = (value: unknown): value is string => typeof value === "string" && /^0x[\da-f]{40}$/i.test(value);
const quantity = (value: unknown): number | undefined => typeof value === "string"
  && /^0x(?:0|[1-9a-f][\da-f]*)$/i.test(value) && uint(Number(value)) ? Number(value) : undefined;

export function validIdentity(value: unknown): value is ApprovalIdentity {
  return record(value) && isHexString(value.hash, 32) && address(value.sender) && uint(value.nonce);
}

export function validStageRemoval(value: unknown): value is StageRemoval {
  return record(value) && value.mode === "operator" && value.poolBefore === 1 && value.poolAfter === 0
    && !("rpcResult" in value) && !("droppedHash" in value) && validSnapshot(value);
}

function validSnapshot(value: unknown): value is Snapshot & { status: "removed" } {
  return record(value) && validIdentity(value) && value.status === "removed" && value.chainId === 31337
    && address(value.target) && isHexString(value.dataHash, 32)
    && uint(value.nextNonce) && value.nextNonce < value.nonce
    && uint(value.deploymentBlock) && isHexString(value.deploymentHash, 32)
    && uint(value.blockNumber) && value.blockNumber >= value.deploymentBlock && isHexString(value.blockHash, 32);
}

export function validRemoval(value: unknown): value is ApprovalRemoval {
  return record(value) && validSnapshot(value)
    && (value.mode === "sole-queued"
      ? !("droppedHash" in value) && value.rpcResult === null && value.poolBefore === 1 && value.poolAfter === 0
      : (value.mode === undefined || value.mode === "hash") && value.droppedHash === value.hash
        && !("rpcResult" in value) && !("poolBefore" in value) && !("poolAfter" in value));
}

export function evidenceName(hash: string): string {
  return "approval-removal-" + hash.toLowerCase() + ".json";
}

export function localRpc(url: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url);
  return !!match && Number(match[1]) <= 65535;
}

export function validRpcReply(value: unknown): value is { result: unknown } {
  return record(value) && value.jsonrpc === "2.0" && value.id === 1 && !("error" in value) && "result" in value;
}

function matchesApproval(tx: unknown, identity: ApprovalIdentity, data: string): boolean {
  return record(tx) && tx.hash === identity.hash && quantity(tx.chainId) === 31337
    && address(tx.from) && tx.from.toLowerCase() === identity.sender.toLowerCase()
    && quantity(tx.nonce) === identity.nonce && quantity(tx.value) === 0 && tx.input === data
    && address(tx.to) && tx.to.toLowerCase() === fork.settlementToken.toLowerCase()
    && tx.blockHash === null && tx.blockNumber === null;
}

// Base Anvil 1.5.1 puts queued entries in "pending" too. Check both maps,
// compare their combined size with txpool_status and establish the gap separately.
function validPool(pool: unknown, status: unknown, identity: ApprovalIdentity, data: string, nextNonce: number,
  queued: boolean, sole: boolean): boolean {
  if (!record(pool) || !record(status)) return false;
  const pendingCount = uint(status.pending) ? status.pending : quantity(status.pending);
  const queuedCount = uint(status.queued) ? status.queued : quantity(status.queued);
  if (pendingCount === undefined || queuedCount === undefined) return false;
  if (sole && pendingCount + queuedCount !== (queued ? 1 : 0)) return false;
  const hashes = new Set<string>();
  let found = false;
  for (const group of [pool.pending, pool.queued]) {
    if (!record(group)) return false;
    for (const [sender, entries] of Object.entries(group)) {
      if (!address(sender) || !record(entries)) return false;
      for (const [nonce, tx] of Object.entries(entries)) {
        if (!record(tx) || !isHexString(tx.hash, 32) || hashes.has(tx.hash)
          || !address(tx.from) || tx.from.toLowerCase() !== sender.toLowerCase()
          || !/^(0|[1-9]\d*)$/.test(nonce) || quantity(tx.nonce) !== Number(nonce)) return false;
        hashes.add(tx.hash);
        // The first nonce Anvil calls free must actually be absent from the pool.
        if (sender.toLowerCase() === identity.sender.toLowerCase() && Number(nonce) === nextNonce) return false;
        if (tx.hash === identity.hash || (sender.toLowerCase() === identity.sender.toLowerCase()
          && (Number(nonce) === identity.nonce || tx.input === data))) {
          if (found || !matchesApproval(tx, identity, data)) return false;
          found = true;
        }
      }
    }
  }
  return found === queued && hashes.size === pendingCount + queuedCount;
}

type Inspection = { kind: "queued"; mode: "hash" | "sole-queued" }
  | { kind: "postcheck" | "removed"; proof: ApprovalRemoval | StageRemoval };
export type InspectionFailure = "NOT_LOCAL" | "RPC_UNAVAILABLE" | "WRONG_FORK" | "NONCE_CONFLICT" | "POOL_CONFLICT" | "TRANSACTION_CONFLICT";
type ReadMethod = "eth_chainId" | "anvil_nodeInfo" | "eth_getBlockByNumber" | "eth_getTransactionCount"
  | "eth_getTransactionReceipt" | "eth_getTransactionByHash" | "txpool_content" | "txpool_status" | "eth_getCode" | "eth_call";

/** Read directly from the configured loopback node. Never expose pool methods through the browser RPC. */
export async function inspectApproval(url: string, manifest: IndexDeployment, identity: ApprovalIdentity,
  phase: Inspection, pin: { blockNumber: number; blockHash: string } = fork): Promise<Result<Snapshot, InspectionFailure>> {
  if (!localRpc(url) || !validIdentity(identity) || manifest.chainId !== 31337
    || (manifest.executionVersion !== 5 && manifest.executionVersion !== 6) || manifest.deploymentBlock <= pin.blockNumber
    || manifest.settlementToken.toLowerCase() !== fork.settlementToken.toLowerCase()) return err("NOT_LOCAL");
  const data = new Interface(["function approve(address,uint256)"])
    .encodeFunctionData("approve", [manifest.contracts.factory, 5_000_000n]);
  const signal = AbortSignal.timeout(4000);
  async function read(method: ReadMethod, ...params: unknown[]): Promise<unknown> {
    const response = await fetch(url, { method: "POST", cache: "no-store", redirect: "error", signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return validRpcReply(body) ? body.result : undefined;
  }
  try {
    const { hash, sender, nonce } = identity;
    const mode = phase.kind === "queued" ? phase.mode : phase.proof.mode;
    const sole = mode === "sole-queued" || mode === "operator";
    // During sender-wide removal the tip must stay fixed. Later GETs can verify
    // that same block by height even after the chain has advanced.
    const blockTag = phase.kind === "queued" || (sole && phase.kind === "postcheck")
      ? "latest" : toQuantity(phase.proof.blockNumber);
    const [chain, info, base, deployment, block, code, latest, pending, receipt, tx] = await Promise.all([
      read("eth_chainId"), read("anvil_nodeInfo"), read("eth_getBlockByNumber", toQuantity(pin.blockNumber), false),
      read("eth_getBlockByNumber", toQuantity(manifest.deploymentBlock), false),
      read("eth_getBlockByNumber", blockTag, false),
      read("eth_getCode", manifest.contracts.factory, "latest"),
      read("eth_getTransactionCount", sender, "latest"), read("eth_getTransactionCount", sender, "pending"),
      read("eth_getTransactionReceipt", hash), read("eth_getTransactionByHash", hash),
    ]);
    if (quantity(chain) !== 31337 || !record(info) || !record(info.forkConfig)
      || (info.forkConfig.forkBlockNumber !== pin.blockNumber
        && info.forkConfig.forkBlockNumber !== String(pin.blockNumber)
        && quantity(info.forkConfig.forkBlockNumber) !== pin.blockNumber)
      || !record(base) || base.hash !== pin.blockHash
      || quantity(base.number) !== pin.blockNumber || !record(deployment) || !isHexString(deployment.hash, 32)
      || quantity(deployment.number) !== manifest.deploymentBlock || !record(block) || !isHexString(block.hash, 32)
      || !isHexString(code, true) || code === "0x") return err("WRONG_FORK");
    const blockNumber = quantity(block.number);
    if (blockNumber === undefined || blockNumber < manifest.deploymentBlock) return err("WRONG_FORK");
    // The approval names this factory, so it must be the one of the deployment file.
    const factory = new Interface(STRATEGY_FACTORY_ABI);
    const call = (name: string) => read("eth_call",
      { to: manifest.contracts.factory, data: factory.encodeFunctionData(name) }, toQuantity(blockNumber));
    const expected = { executionVersion: manifest.executionVersion, implementation: manifest.contracts.implementation,
      executor: manifest.contracts.executor, settlementToken: manifest.settlementToken };
    const bindings = await Promise.all(Object.entries(expected).map(async ([name, value]) =>
      await call(name) === factory.encodeFunctionResult(name, [value])));
    if (bindings.includes(false)) return err("WRONG_FORK");
    if (manifest.executionVersion === 6) {
      const config = await call("routeConfig");
      if (!isHexString(config, true)) return err("WRONG_FORK");
      const [routes] = factory.decodeFunctionResult("routeConfig", config);
      const encoded = AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [manifest.settlementToken, routes]);
      if (keccak256(encoded) !== manifest.routeConfigHash) return err("WRONG_FORK");
    }
    const minedNonce = quantity(latest), nextNonce = quantity(pending);
    if (minedNonce === undefined || nextNonce === undefined || minedNonce > nextNonce || nextNonce >= nonce)
      return err("NONCE_CONFLICT");
    if (sole && (minedNonce !== nextNonce || (phase.kind !== "queued" && nextNonce !== phase.proof.nextNonce)))
      return err("NONCE_CONFLICT");
    if (receipt !== null || (tx !== null && (phase.kind !== "queued" || !matchesApproval(tx, identity, data))))
      return err("TRANSACTION_CONFLICT");
    const height = toQuantity(blockNumber);
    const [canonical, pinnedNonce, pool, status] = await Promise.all([
      sole && blockTag === "latest" ? read("eth_getBlockByNumber", height, false) : block,
      sole ? read("eth_getTransactionCount", sender, height) : latest,
      read("txpool_content"), read("txpool_status"),
    ]);
    if (!record(canonical) || quantity(canonical.number) !== blockNumber || canonical.hash !== block.hash)
      return err("WRONG_FORK");
    if (quantity(pinnedNonce) !== minedNonce) return err("NONCE_CONFLICT");
    if (!validPool(pool, status, identity, data, nextNonce, phase.kind === "queued", sole)) return err("POOL_CONFLICT");
    const dataHash = keccak256(data);
    if (phase.kind !== "queued") {
      const { proof } = phase;
      if ((!validRemoval(proof) && !validStageRemoval(proof)) || proof.hash !== hash || proof.sender !== sender || proof.nonce !== nonce
        || proof.target !== manifest.settlementToken || proof.dataHash !== dataHash
        || proof.deploymentBlock !== manifest.deploymentBlock || proof.deploymentHash !== deployment.hash
        || proof.blockNumber !== blockNumber || proof.blockHash !== block.hash) return err("WRONG_FORK");
    }
    return ok({ hash, sender, nonce, chainId: 31337, target: manifest.settlementToken, dataHash,
      deploymentBlock: manifest.deploymentBlock, deploymentHash: deployment.hash, blockNumber, blockHash: block.hash, nextNonce });
  } catch {
    return err("RPC_UNAVAILABLE");
  }
}
