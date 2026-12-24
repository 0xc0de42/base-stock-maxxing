import assert from "node:assert/strict";
import { Contract, Interface, ZeroHash, getAddress, type JsonRpcProvider } from "ethers";
import { addressSchema, hashSchema, routeStatusSchema } from "@fusion/catalog-contracts";
import { z } from "zod";
import { requestSimulation } from "../../../frontend/src/fusion/index/requestSimulation";
import { clanker } from "./recipes";
import { parallel } from "../seed/batches";
import type { Runtime } from "./trades";

export function localOrigin(value: string | undefined) {
  if (!value || !/^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/.test(value)) return undefined;
  return new URL(value);
}

export function simulationTransport(origin: URL): typeof requestSimulation {
  return (action, signal) => requestSimulation(action, signal, (_, init) =>
    fetch(new URL("/api/v1/nested/simulate", origin), init));
}

const abi = [
  "event RouteRegistered(address indexed asset,address indexed issuer,bytes32 indexed digest,uint256 positionId)",
  "function routeDigest(address) view returns(bytes32)", "function verifier() view returns(address)",
];
export const registration = z.object({
  asset: addressSchema, start: z.int().nonnegative(), nonce: z.int().nonnegative(),
  receipt: z.object({ hash: hashSchema, blockHash: hashSchema, digest: hashSchema }).optional(),
});

async function registered(rpc: JsonRpcProvider, executor: string, verifier: string,
  record: z.infer<typeof registration>, digest: string) {
  const iface = new Interface(abi);
  const logs = await rpc.getLogs({ address: executor, fromBlock: record.start + 1, toBlock: "latest",
    topics: iface.encodeFilterTopics("RouteRegistered", [record.asset, null, digest]) });
  assert.equal(logs.length, 1, "Ambiguous registration");
  const { transactionHash: hash, blockHash, blockNumber } = logs[0];
  const [tx, receipt, block] = await Promise.all([
    rpc.getTransaction(hash), rpc.getTransactionReceipt(hash), rpc.getBlock(blockNumber),
  ]);
  assert(tx?.from === verifier && tx.to === executor && tx.nonce === record.nonce &&
    receipt?.status === 1 && receipt.blockHash === blockHash && block?.hash === blockHash, "Registration changed");
  const evidence = { hash, blockHash, digest };
  if (record.receipt) assert.deepEqual(record.receipt, evidence);
  return evidence;
}

export function safeToRelease(status: z.infer<typeof routeStatusSchema>) {
  return status.status === "unavailable" || (status.status === "retry" &&
    (status.submission === "not_attempted" || status.reason === "BUSY" || status.reason === "INDEXING"));
}

export async function routes(ctx: Runtime, origin: URL, width: number, mode: "plan" | "add" | "verify") {
  const { rpc, run, client } = ctx;
  const { executor, factory } = client.manifest.contracts;
  const contract = new Contract(executor, abi, rpc);
  const verifier = getAddress(await contract.verifier());
  assert.equal(verifier, (await rpc.getSigner(16)).address);
  const issues = new Map<string, string>();
  // Reconcile every outstanding verifier claim before allowing new writes.
  for (const [key, record] of Object.entries(run.registrations)) {
    assert(Object.entries(clanker).some(([id, token]) => id === key && record.asset === token));
    if (record.receipt) continue;
    const digest = hashSchema.parse(await contract.routeDigest(record.asset));
    assert(digest !== ZeroHash, "Unresolved route registration for " + key);
    const receipt = await registered(rpc, executor, verifier, record, digest);
    assert(mode === "add", "Resume confirmed registration with curated-add");
    record.receipt = receipt;
    ctx.save();
  }
  const entries = Object.entries(clanker);
  const digests = new Map<string, string>();
  await parallel(entries, width, async ([key, token]) => {
    const digest = hashSchema.parse(await contract.routeDigest(token));
    const previous = run.registrations[key];
    if (previous) {
      assert(previous.asset === token && digest !== ZeroHash, "Unresolved route registration for " + key);
      await registered(rpc, executor, verifier, previous, digest);
    }
    const saved = run.routes[key];
    if (saved) {
      assert(saved.token === token && saved.digest === digest && (await rpc.getBlock(saved.block))?.hash === saved.hash,
        "Route evidence changed for " + key);
    } else if (mode === "verify") {
      issues.set(key, "MISSING_ROUTE_REVIEW");
    }
    digests.set(key, digest);
  });
  // Registrations share one verifier nonce. Refresh each digest before a write.
  for (const [key, token] of entries) {
    rpc.stop?.throwIfAborted();
    let digest = mode === "add" ? hashSchema.parse(await contract.routeDigest(token)) : digests.get(key);
    assert(digest && digest === digests.get(key), "Route changed during preflight");
    if (mode !== "add") {
      if (digest === ZeroHash) issues.set(key, "REGISTRATION_REQUIRED");
      console.log(key, token, digest === ZeroHash ? "registration required" : "registered", digest);
      continue;
    }
    // Only add may call the write-capable route service. A timeout on an
    // unregistered asset leaves an explicit nonce claim for recovery.
    const missing = digest === ZeroHash;
    if (missing) {
      const nonce = await rpc.getTransactionCount(verifier);
      assert.equal(nonce, await rpc.getTransactionCount(verifier, "pending"));
      run.registrations[key] = { nonce, start: await rpc.getBlockNumber(), asset: token };
      ctx.save();
    }
    const response = await fetch(new URL("/api/v1/assets/route-check", origin), {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chainId: 31337, factory, executor, token }), signal: AbortSignal.timeout(50_000),
    });
    const result = routeStatusSchema.parse(await response.json());
    if (result.status !== "ready") {
      if (missing) {
        assert(safeToRelease(result) &&
          await rpc.getTransactionCount(verifier, "pending") === run.registrations[key].nonce,
          "Check registration nonce and receipt for " + key);
        delete run.registrations[key];
        ctx.save();
      }
      issues.set(key, result.reason);
      console.warn(key, result.reason);
      continue;
    }
    assert.equal((await rpc.getBlock(result.block))?.hash, result.hash);
    digest = hashSchema.parse(await contract.routeDigest(token));
    assert.notEqual(digest, ZeroHash);
    if (missing) {
      const record = run.registrations[key];
      record.receipt = await registered(rpc, executor, verifier, record, digest);
      ctx.save();
    }
    const { route } = await client.route(token, await client.block());
    run.routes[key] = { token, digest, block: result.block, hash: result.hash, route, liquidity: "bidirectional_probe_passed" };
    ctx.save();
    console.log(key, "verified", digest);
  }
  return issues;
}
