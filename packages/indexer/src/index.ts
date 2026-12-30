import { isDeepStrictEqual } from "node:util";
import { and, count, eq } from "ponder";
import { ponder } from "ponder:registry";
import { checkpoint, eventLog, portfolio, settlement, source, streamHead } from "ponder:schema";
import { settings } from "../ponder.config.js";
import { eventId, type RawLog } from "./creation.js";
import { verifyCreation, verifyFactory } from "./bindings.js";

const stream = {
  scopeId: settings.scopeId,
  generationId: settings.generationId,
  streamId: "local",
};
const start = BigInt(settings.startBlock);
const sourceId = settings.factory;

// Ponder commits a callback that returns normally. Reject the callback on a
// typed evidence error to roll back the entire block and withhold coverage.
ponder.on("FusionFactory:PortfolioCreated", async ({ event, context }) => {
  const proof = await verifyCreation(context.client, sourceId, event);
  if (proof.kind === "error") throw new Error(proof.error.code);
  const { vault, creator, shares, spent, amounts, name, symbol } = proof.value;
  const { block, transaction } = event;
  const raw = (kind: "PortfolioCreated" | "Deposited", entry: RawLog) => ({
    ...stream,
    sourceId,
    kind,
    eventId: eventId(stream.scopeId, block.hash, transaction.hash, entry),
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
    transactionHash: transaction.hash,
    transactionIndex: transaction.transactionIndex,
    emitter: entry.address,
    logIndex: entry.logIndex,
    topics: entry.topics,
    data: entry.data,
  });

  const seed = raw("Deposited", proof.value.deposit);
  const creation = raw("PortfolioCreated", proof.value.creation);
  const { db } = context;
  const previous = await db.find(eventLog, { ...stream, eventId: creation.eventId });
  if (previous) {
    const priorSeed = await db.find(eventLog, { ...stream, eventId: seed.eventId });
    if (!isDeepStrictEqual(previous, creation) || !isDeepStrictEqual(priorSeed, seed)) {
      throw new Error("CONFLICTING_CREATION");
    }
    return;
  }

  await db.insert(eventLog).values([seed, creation]);
  await db.insert(settlement).values({
    ...stream,
    eventId: seed.eventId,
    kind: seed.kind,
    vault,
    actor: creator,
    shares,
    quote: spent,
    amounts,
  });
  await db.insert(portfolio).values({
    ...stream,
    sourceId,
    vault,
    factory: sourceId,
    creator,
    token: vault,
    name,
    symbol,
    creationEventId: creation.eventId,
    seedEventId: seed.eventId,
    initialShares: shares,
    initialSpend: spent,
  });
});

ponder.on("Local:block", async ({ event, context }) => {
  const { block } = event;
  const { db } = context;
  if (block.number === start) {
    if (block.hash !== settings.anchorHash) throw new Error("FACTORY_ANCHOR_MISMATCH");
    const verified = await verifyFactory(context.client, sourceId, block);
    if (verified.kind === "error") throw new Error(verified.error.code);
    await db.insert(source).values({
      ...stream,
      sourceId,
      family: "clanker-vault",
      version: 5,
      emitter: sourceId,
      originChain: context.chain.id,
      rpcChain: context.chain.id,
      deploymentBlock: start,
      startBlock: start,
      endBlock: settings.endBlock.kind === "some" ? BigInt(settings.endBlock.value) : null,
      anchorHash: block.hash,
      abiRevision: "clanker-vault-v5",
    });
  } else {
    const previous = await db.find(streamHead, stream);
    if (!previous || previous.throughBlock + 1n !== block.number || previous.throughHash !== block.parentHash) {
      throw new Error("NONCONTIGUOUS_BLOCK");
    }
  }

  // The block callback sorts after every transaction. Count persisted facts
  // in Ponder's transaction so retries and reorgs need no in-memory counter.
  const [{ logCount }] = await db.sql
    .select({ logCount: count() })
    .from(eventLog)
    .where(
      and(
        eq(eventLog.scopeId, stream.scopeId),
        eq(eventLog.generationId, stream.generationId),
        eq(eventLog.streamId, stream.streamId),
        eq(eventLog.blockNumber, block.number),
        eq(eventLog.blockHash, block.hash),
        eq(eventLog.sourceId, sourceId),
      ),
    );
  const through = { throughBlock: block.number, throughHash: block.hash };
  await db.insert(checkpoint).values({
    ...stream,
    ...through,
    fromBlock: block.number,
    throughTimestamp: block.timestamp,
    previousHash: block.number === start ? null : block.parentHash,
    logCount,
    sourceCounts: { [sourceId]: logCount },
  });
  const next = { ...through, revision: block.number - start + 1n };
  await db
    .insert(streamHead)
    .values({ ...stream, fromBlock: start, ...next })
    .onConflictDoUpdate(next);
});
