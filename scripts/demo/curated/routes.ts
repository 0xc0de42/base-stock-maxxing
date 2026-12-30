import assert from "node:assert/strict";
import { Contract, Interface, ZeroHash } from "ethers";
import { addressSchema, hashSchema } from "@fusion/catalog-contracts";
import { z } from "zod";
import { requestSimulation } from "../../../frontend/src/fusion/index/requestSimulation";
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

/** A restored collection only consumes evidence from its own journal. */
export async function verifyHistoricalRoutes(ctx: Runtime, tokens: Readonly<Record<string, string>>, width: number) {
  const { rpc, run, client } = ctx;
  const { executor } = client.manifest.contracts;
  const contract = new Contract(executor, abi, rpc);
  const iface = new Interface(abi);
  assert(Object.keys(run.registrations).every(key => tokens[key]), "Unknown registration");
  await parallel(Object.entries(tokens), width, async ([key, token]) => {
    const saved = run.routes[key];
    assert(saved && saved.token === token && saved.digest !== ZeroHash &&
      (await rpc.getBlock(saved.block))?.hash === saved.hash &&
      await contract.routeDigest(token) === saved.digest, "Route evidence changed for " + key);
    const record = run.registrations[key];
    if (!record) return;
    const proof = record.receipt;
    assert(proof && record.asset === token && proof.digest === saved.digest, "Incomplete registration");
    const [tx, receipt] = await Promise.all([
      rpc.getTransaction(proof.hash), rpc.getTransactionReceipt(proof.hash),
    ]);
    assert(tx?.from === await contract.verifier() && tx?.to === executor && tx.nonce === record.nonce &&
      receipt?.status === 1 && receipt.blockNumber > record.start && receipt.blockHash === proof.blockHash &&
      (await rpc.getBlock(receipt.blockNumber))?.hash === proof.blockHash, "Registration changed");
    const matching = receipt.logs.filter(log => log.address === executor &&
      log.topics[0] === iface.getEvent("RouteRegistered")?.topicHash);
    assert.equal(matching.length, 1, "Ambiguous registration");
    const event = iface.decodeEventLog("RouteRegistered", matching[0].data, matching[0].topics);
    assert(event.asset === token && event.digest === saved.digest, "Registration changed");
  });
}
