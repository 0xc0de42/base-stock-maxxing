import { and, asc, eq } from "ponder";
import { ponder, type Event } from "ponder:registry";
import {
  checkpoint,
  eventLog,
  factoryBinding,
  feeEscrow,
  portfolio,
  settlement,
  source,
  streamHead,
  vaultBinding,
} from "ponder:schema";
import { bindingHead, executor, settings } from "../ponder.config.js";
import { log } from "./creation.js";
import { verifyCreation, verifyFactory, verifyNative } from "./bindings.js";
import { bindingClient } from "./deployment.js";
import { decodeLocalLog } from "./events.js";
import { applyEvent, insertRaw, rawEvent, type Db, type Position } from "./project.js";
import { seedFacts } from "./replay.js";
import { verifyBlock } from "./coverage.js";
import { initializeBalances } from "./balances.js";

const stream = {
  scopeId: settings.scopeId,
  generationId: settings.generationId,
  streamId: "local",
};
const start = BigInt(settings.startBlock);
const client = bindingClient(settings.rpcUrl);
const sources = settings.mode === "local" ? settings.sources : [];

ponder.on("FusionFactory:PortfolioCreated", async ({ event, context }) => {
  const { db } = context;
  const deployment = sources.find((item) => item.contracts.factory === event.log.address.toLowerCase());
  if (
    settings.mode === "local" &&
    (!deployment || deployment.issuanceModel === "native" || BigInt(deployment.deploymentBlock) > event.block.number)
  )
    throw new Error("UNKNOWN_FACTORY");
  const sourceId = deployment?.contracts.factory ?? settings.factory;
  const proof = await verifyCreation(client, sourceId, event, deployment);
  if (proof.kind === "error") throw new Error(proof.error.code);
  const { vault, creator, shares, spent, amounts, name, symbol, policy, metadataUri, head, assets } = proof.value;
  const seed = rawEvent(stream, sourceId, event, proof.value.deposit, "Deposited");
  const creation = rawEvent(stream, sourceId, event, proof.value.creation, "PortfolioCreated");
  const fresh = await insertRaw(db, stream, creation);
  if (!fresh) {
    if (await insertRaw(db, stream, seed)) throw new Error("CONFLICTING_CREATION");
    return;
  }

  await db.insert(portfolio).values({
    ...stream,
    sourceId,
    vault,
    factory: sourceId,
    creator,
    token: vault,
    name: name.kind === "some" ? name.value : null,
    symbol: symbol.kind === "some" ? symbol.value : null,
    creationEventId: creation.eventId,
    seedEventId: seed.eventId,
    initialShares: shares,
    initialSpend: spent,
    launchBlock: event.block.number,
    isolated: !deployment,
  });
  if (!deployment) {
    // The isolated first-loop fixture intentionally subscribes to creation
    // only. Full local replay below captures every verified emitter.
    await insertRaw(db, stream, seed);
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
    return;
  }

  const binding = {
    ...stream,
    sourceId,
    vault,
    creationEventId: creation.eventId,
    version: policy.version,
    settlementToken: deployment.settlementToken,
    bindingBlock: head.number,
    bindingHash: head.hash,
  };
  const verified = await db.insert(vaultBinding).values({
    ...binding,
    assets,
    implementation: deployment.contracts.implementation,
    metadataUri: metadataUri.kind === "some" ? metadataUri.value : null,
    ...(policy.version === 5
      ? { depositRate: policy.fees[0], withdrawalRate: policy.fees[1], accumulationBps: policy.fees[2] }
      : {}),
  });
  if (policy.version === 5) {
    await db.insert(feeEscrow).values({
      ...binding,
      escrow: policy.escrow,
      protocolRecipient: policy.protocolRecipient,
      initialCreatorRecipient: creator,
      creatorRecipient: creator,
    });
  }
  await initializeBalances(db, stream, verified);
  const facts = seedFacts(proof.value);
  if (facts.kind === "error") throw new Error(facts.error.code);
  for (const fact of facts.value) {
    const raw = rawEvent(stream, sourceId, event, fact.log, fact.decoded.eventName);
    await applyEvent(db, stream, raw, fact.decoded);
  }
});

type Callback = Position & { log: Event<"Vault:Transfer">["log"] };
async function child(db: Db, event: Callback, family: "vault" | "escrow") {
  const entry = log.safeParse(event.log);
  if (!entry.success) throw new Error("INVALID_EVENT_LOG");
  const address = entry.data.address;
  const binding =
    family === "vault"
      ? await db.find(portfolio, { ...stream, vault: address })
      : await db.find(feeEscrow, { ...stream, escrow: address });
  // Ignore callbacks preceding registration and unrelated escrow emitters.
  // The block proof requires every selected log, including those before creation.
  if (!binding) return;
  const parsed = decodeLocalLog(entry.data);
  if (parsed.kind === "error") throw new Error(parsed.error.code);
  const raw = rawEvent(stream, binding.sourceId, event, entry.data, parsed.value.eventName);
  await applyEvent(db, stream, raw, parsed.value);
}

for (const name of [
  "Vault:Transfer",
  "Vault:Deposited",
  "Vault:Redeemed",
  "Vault:CashReinvested",
  "Vault:FeeCharged",
  "Vault:Closed",
] as const) {
  ponder.on(name, ({ event, context }) => child(context.db, event, "vault"));
}
for (const name of ["Escrow:Credited", "Escrow:Claimed", "Escrow:CreatorRecipientUpdated"] as const) {
  ponder.on(name, ({ event, context }) => child(context.db, event, "escrow"));
}

ponder.on("NativeFactory:PortfolioLaunched", async ({ event, context }) => {
  const deployment = sources.find((item) => item.contracts.factory === event.log.address.toLowerCase());
  if (!deployment || deployment.issuanceModel !== "native") throw new Error("UNKNOWN_FACTORY");
  const checked = await verifyNative(client, deployment, event);
  if (checked.kind === "error") throw new Error(checked.error.code);
  const entry = log.safeParse(event.log);
  if (!entry.success) throw new Error("INVALID_EVENT_LOG");
  const decoded = decodeLocalLog(entry.data);
  if (decoded.kind === "error") throw new Error(decoded.error.code);
  await applyEvent(
    context.db,
    stream,
    rawEvent(stream, deployment.contracts.factory, event, entry.data, "PortfolioLaunched"),
    decoded.value,
  );
});

// Pair the optional native market with its registration during ordered
// receipt verification. A dropped callback must still fail coverage.
for (const name of ["LocalExecutor:RouteRegistered", "LocalExecutor:ClankerMarketRegistered"] as const) {
  ponder.on(name, async ({ event, context }) => {
    const entry = log.safeParse(event.log);
    if (
      !entry.success ||
      !executor ||
      executor.executor !== entry.data.address ||
      BigInt(executor.deploymentBlock) > event.block.number
    )
      throw new Error("INVALID_EXECUTOR_LOG");
    const parsed = decodeLocalLog(entry.data);
    if (parsed.kind === "error" || name !== "LocalExecutor:" + parsed.value.eventName)
      throw new Error("INVALID_EXECUTOR_LOG");
    await insertRaw(context.db, stream, rawEvent(stream, executor.executor, event, entry.data, parsed.value.eventName));
  });
}

ponder.on("Local:block", async ({ event, context }) => {
  const { block } = event;
  const { db } = context;
  if (block.number === start) {
    if (block.hash !== settings.anchorHash) throw new Error("FACTORY_ANCHOR_MISMATCH");
    if (settings.mode === "fixture") {
      const verified = await verifyFactory(context.client, settings.factory, block);
      if (verified.kind === "error") throw new Error(verified.error.code);
    }
  } else {
    const previous = await db.find(streamHead, stream);
    if (!previous || previous.throughBlock + 1n !== block.number || previous.throughHash !== block.parentHash) {
      throw new Error("NONCONTIGUOUS_BLOCK");
    }
  }

  const active =
    settings.mode === "fixture"
      ? [
          {
            contracts: { factory: settings.factory },
            deploymentBlock: settings.startBlock,
            issuanceModel: "clanker-vault",
            executionVersion: 5,
            anchorHash: settings.anchorHash,
          },
        ]
      : sources.filter((item) => BigInt(item.deploymentBlock) <= block.number);
  const sourceCounts: Record<string, number> = {};
  if (executor && BigInt(executor.deploymentBlock) <= block.number) {
    sourceCounts[executor.executor] = 0;
    if (BigInt(executor.deploymentBlock) === block.number) {
      if (executor.anchorHash !== block.hash) throw new Error("EXECUTOR_ANCHOR_MISMATCH");
      await db.insert(source).values({
        ...stream,
        sourceId: executor.executor,
        family: "local-executor",
        version: 1,
        emitter: executor.executor,
        originChain: context.chain.id,
        rpcChain: context.chain.id,
        deploymentBlock: block.number,
        startBlock: block.number,
        endBlock: settings.endBlock.kind === "some" ? BigInt(settings.endBlock.value) : null,
        anchorHash: block.hash,
        abiRevision: "local-executor-v1",
      });
    }
  }
  for (const item of active) {
    const sourceId = item.contracts.factory;
    sourceCounts[sourceId] = 0;
    if (BigInt(item.deploymentBlock) !== block.number) continue;
    if (item.anchorHash !== block.hash) throw new Error("FACTORY_ANCHOR_MISMATCH");
    await db.insert(source).values({
      ...stream,
      sourceId,
      family: item.issuanceModel,
      version: item.executionVersion,
      emitter: sourceId,
      originChain: context.chain.id,
      rpcChain: context.chain.id,
      deploymentBlock: block.number,
      startBlock: block.number,
      endBlock: settings.endBlock.kind === "some" ? BigInt(settings.endBlock.value) : null,
      anchorHash: block.hash,
      abiRevision: item.issuanceModel + "-v" + item.executionVersion,
    });
    if ("codeHashes" in item && settings.mode === "local" && bindingHead) {
      const pin = settings.pin.kind === "some" ? settings.pin.value : undefined;
      await db.insert(factoryBinding).values({
        ...stream,
        sourceId,
        version: item.executionVersion,
        settlementToken: item.settlementToken,
        bindingBlock: bindingHead.number,
        bindingHash: bindingHead.hash,
        executor: item.contracts.executor,
        implementation: item.contracts.implementation,
        factoryCodeHash: item.codeHashes.factory,
        executorCodeHash: item.codeHashes.executor,
        implementationCodeHash: item.codeHashes.implementation,
        routePolicyVersion: item.issuanceModel === "clanker-vault" ? item.routePolicyVersion : null,
        forkInstance: pin?.instance,
        pinBlock: pin ? BigInt(pin.blockNumber) : null,
        pinHash: pin?.blockHash,
      });
    }
  }

  // Ponder's block callback runs after transactions, inside the same commit.
  const rows = await db.sql
    .select()
    .from(eventLog)
    .where(
      and(
        eq(eventLog.scopeId, stream.scopeId),
        eq(eventLog.generationId, stream.generationId),
        eq(eventLog.streamId, stream.streamId),
        eq(eventLog.blockNumber, block.number),
      ),
    )
    .orderBy(asc(eventLog.logIndex));
  if (settings.mode === "local") {
    const proof = await verifyBlock(client, db, stream, sources, block, rows);
    if (proof.kind === "error") throw new Error(proof.error.code);
  }
  for (const row of rows) {
    if (row.blockHash !== block.hash || !Object.hasOwn(sourceCounts, row.sourceId))
      throw new Error("INVALID_SOURCE_INTERVAL");
    sourceCounts[row.sourceId]++;
  }
  const through = { throughBlock: block.number, throughHash: block.hash };
  await db.insert(checkpoint).values({
    ...stream,
    ...through,
    fromBlock: block.number,
    throughTimestamp: block.timestamp,
    previousHash: block.number === start ? null : block.parentHash,
    logCount: rows.length,
    sourceCounts,
  });
  const next = { ...through, revision: block.number - start + 1n };
  await db
    .insert(streamHead)
    .values({ ...stream, fromBlock: start, ...next })
    .onConflictDoUpdate(next);
});
