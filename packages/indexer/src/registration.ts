import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { clankerMarket, routeRegistration } from "ponder:schema";
import { isHex, keccak256, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import { log, position } from "./creation.js";
import { canonical, type BindingClient, type Head } from "./deployment.js";
import type { Db, RawEvent, Stream } from "./project.js";
import { proveRoute, routesAbi, type Market, type Registration, type StoredPath } from "./route-proof.js";
import { blockHash, contractAddress, type ExecutorSource } from "./sources.js";

export type MarketEvidence = Market & { eventId: Hash; logIndex: number };
export type RegistrationError = {
  code: "INVALID_RECEIPT" | "INVALID_ROUTE_PROOF" | "REGISTRATION_UNAVAILABLE" | "BINDING_HEAD_CHANGED";
};

const transaction = position.omit({ transactionHash: true }).extend({
  hash: blockHash,
  chainId: z.literal(31337),
  from: contractAddress,
  to: log.shape.address.nullable(),
  input: z.custom<Hex>((value) => isHex(value) && value.length % 2 === 0),
});
type Receipt = { from: Address; to: Address | null };

async function storedPath(
  client: BindingClient,
  executor: Address,
  asset: Address,
  head: Head,
  kind: number,
): Promise<Result<StoredPath, RegistrationError>> {
  const contract = { address: executor, abi: routesAbi, blockHash: head.hash, requireCanonical: true } as const;
  switch (kind) {
    case 2: {
      const [tickSpacing, hook] = await Promise.all([
        client.readContract({ ...contract, functionName: "clankerTickSpacing", args: [asset] }),
        client.readContract({ ...contract, functionName: "hook" }),
      ]);
      return ok({ kind, tickSpacing, hook });
    }
    case 3: {
      const route = await client.readContract({ ...contract, functionName: "legacyRoute", args: [asset] });
      return ok({ kind, route });
    }
    default:
      return err({ code: "INVALID_ROUTE_PROOF" });
  }
}

async function verifyRegistration(
  client: BindingClient,
  source: ExecutorSource,
  receipt: Receipt,
  raw: RawEvent,
  event: Registration,
  market: Option<MarketEvidence>,
) {
  const { executor, verifier } = source;
  try {
    const parsed = transaction.safeParse(await client.getTransaction({ hash: raw.transactionHash }));
    if (!parsed.success) return err({ code: "INVALID_RECEIPT" } as const);
    const tx = parsed.data;
    if (
      tx.hash !== raw.transactionHash ||
      tx.blockHash !== raw.blockHash ||
      tx.blockNumber !== raw.blockNumber ||
      tx.transactionIndex !== raw.transactionIndex ||
      tx.from !== receipt.from ||
      tx.to !== receipt.to ||
      (tx.to === executor && tx.from !== verifier)
    )
      return err({ code: "INVALID_RECEIPT" } as const);
    const direct = tx.to === executor ? some({ input: tx.input, timestamp: raw.blockTimestamp }) : none<never>();

    // Only read fields known to be immutable or append-only for this exact
    // implementation. A once-registered pool can now have zero liquidity.
    const head = await client.getBlock();
    const fixed = { address: executor, blockHash: head.hash, requireCanonical: true } as const;
    const query = { ...fixed, abi: routesAbi, args: [event.asset] } as const;
    const [code, kind, digest] = await Promise.all([
      client.getCode(fixed),
      client.readContract({ ...query, functionName: "assetKind" }),
      client.readContract({ ...query, functionName: "routeDigest" }),
    ]);
    if (!code || keccak256(code) !== source.codeHash) return err({ code: "INVALID_ROUTE_PROOF" } as const);
    const stored = await storedPath(client, executor, event.asset, head, kind);
    if (stored.kind === "error") return stored;
    const proof = proveRoute(event, stored.value, digest, market, direct, source.policy);
    if (proof.kind === "error") return proof;
    if (!(await canonical(client, head, { number: raw.blockNumber, hash: raw.blockHash })))
      return err({ code: "BINDING_HEAD_CHANGED" } as const);
    return ok({ ...proof.value, bindingBlock: head.number, bindingHash: head.hash });
  } catch {
    return err({ code: "REGISTRATION_UNAVAILABLE" } as const);
  }
}

// Called only after matching the selected callbacks against the full successful
// receipt. The executor emits the direct V5 market immediately before RouteRegistered.
export async function applyRegistration(
  client: BindingClient,
  db: Db,
  stream: Stream,
  source: ExecutorSource,
  receipt: Receipt,
  raw: RawEvent,
  event: Registration,
  market: Option<MarketEvidence>,
): Promise<Result<void, RegistrationError>> {
  if (market.kind === "some" && market.value.logIndex + 1 !== raw.logIndex) return err({ code: "INVALID_ROUTE_PROOF" });
  const proof = await verifyRegistration(client, source, receipt, raw, event, market);
  if (proof.kind === "error") return proof;
  const { factory, executor, verifier } = source;
  const { asset, issuer, positionId, digest: routeDigest } = event;
  await db.insert(routeRegistration).values({
    ...stream,
    eventId: raw.eventId,
    factory,
    executor,
    verifier,
    routePolicyVersion: source.policy,
    asset,
    issuer,
    positionId,
    routeDigest,
    ...proof.value,
  });
  if (market.kind === "some") {
    const { eventId, poolId, tickSpacing } = market.value;
    await db.insert(clankerMarket).values({
      ...stream,
      eventId,
      asset,
      executor,
      poolId,
      tickSpacing,
      registrationEventId: raw.eventId,
    });
  }
  return ok(undefined);
}
