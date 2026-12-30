import { isDeepStrictEqual } from "node:util";
import { and, asc, between, eq } from "ponder";
import { ponder, type Event } from "ponder:registry";
import { checkpoint, clankerLaunch, eventLog, launchWindow, source, streamHead } from "ponder:schema";
import { numberToHex } from "viem";
import { base, checkpointInterval, settings } from "../../ponder.config.js";
import { log } from "../creation.js";
import { insertRaw, rawEvent, type Db, type RawEvent } from "../project.js";
import { enrich } from "./enrichment.js";
import { decodeClankerLaunch, pairTypeOf, type Launch } from "./events.js";
import { blockEvidence } from "./receipts.js";
import type { BaseStream } from "./transport.js";

const stream = { scopeId: settings.scopeId, generationId: settings.generationId, streamId: "base" };

for (const name of [
  "ClankerV0:TokenCreated",
  "ClankerV1:TokenCreated",
  "ClankerV3:TokenCreated",
  "ClankerV31:TokenCreated",
  "ClankerV4:TokenCreated",
  "ClankerV5:Launched",
] as const) {
  ponder.on(name, async ({ event, context }) => {
    // Ponder 0.18 stores four nullable topic columns in its sync cache.
    // Remove only trailing SQL nulls. A missing indexed field still fails decoding.
    const topics: unknown[] = [...event.log.topics];
    while (topics.at(-1) === null) topics.pop();
    const entry = log.safeParse({ ...event.log, topics });
    if (!base || context.chain?.id !== 8453) throw new Error("WRONG_BASE_CHAIN");
    if (!entry.success) throw new Error("INVALID_LAUNCH_LOG");
    const { block, transaction } = event;
    const parsed = decodeClankerLaunch({
      ...entry.data,
      blockNumber: numberToHex(block.number),
      blockHash: block.hash,
      transactionHash: transaction.hash,
      transactionIndex: numberToHex(transaction.transactionIndex),
      logIndex: numberToHex(entry.data.logIndex),
    });
    if (parsed.kind === "error") throw new Error(parsed.error.code);
    await insertRaw(
      context.db,
      stream,
      rawEvent(
        stream,
        entry.data.address,
        event,
        entry.data,
        parsed.value.version === "v5" ? "Launched" : "TokenCreated",
      ),
    );
  });
}

async function projectBlock(db: Db, archive: BaseStream, height: number, rows: RawEvent[]) {
  const result = await blockEvidence(archive.request, archive.window, height);
  if (result.kind === "error") throw new Error(result.error.code);
  const { header, logs } = result.value;
  if (logs.length !== rows.length) throw new Error("INCOMPLETE_LAUNCH_BLOCK");
  const launches: Launch[] = [];
  for (const [index, entry] of logs.entries()) {
    const parsed = decodeClankerLaunch(entry);
    if (parsed.kind === "error") throw new Error(parsed.error.code);
    const row = rows[index];
    if (
      row.blockHash !== header.hash ||
      row.blockTimestamp !== BigInt(header.timestamp) ||
      row.emitter !== entry.address ||
      row.sourceId !== entry.address ||
      row.transactionHash !== entry.transactionHash ||
      row.transactionIndex !== Number(entry.transactionIndex) ||
      row.logIndex !== Number(entry.logIndex) ||
      row.data !== entry.data ||
      !isDeepStrictEqual(row.topics, entry.topics)
    )
      throw new Error("INCOMPLETE_LAUNCH_BLOCK");
    launches.push(parsed.value);
  }
  const enriched = await enrich(archive.request, header.hash, launches);
  for (const [index, item] of enriched.entries()) {
    await db.insert(clankerLaunch).values({
      ...stream,
      eventId: rows[index].eventId,
      token: item.token,
      factory: item.factory,
      version: item.version,
      name: item.name.kind === "some" ? item.name.value : null,
      symbol: item.symbol.kind === "some" ? item.symbol.value : null,
      paired: item.paired.kind === "some" ? item.paired.value : null,
      pairType: item.paired.kind === "some" ? pairTypeOf(item.paired.value) : null,
      poolId: item.poolId.kind === "some" ? item.poolId.value : null,
      positionId: item.positionId.kind === "some" ? item.positionId.value : null,
      position: item.position.kind === "some" ? item.position.value : null,
    });
  }
  return header;
}

async function advance(db: Db, archive: BaseStream, block: Event<"BasePin:block">["block"]) {
  const { window, occupied } = archive;
  const { pin, start, sources, hours, cutoff } = window;
  const previous = await db.find(streamHead, stream);
  const height = Number(block.number);
  const first = BigInt(start.number);
  const fromBlock = previous ? previous.throughBlock + 1n : first;
  if (height !== (previous ? Math.min(Number(previous.throughBlock) + checkpointInterval, pin.number) : start.number))
    throw new Error("NONCONTIGUOUS_LAUNCH_RANGE");
  if (!previous) {
    await db.insert(launchWindow).values({
      ...stream,
      hours,
      cutoff: BigInt(cutoff),
      startBlock: first,
      startHash: start.hash,
      pinNumber: BigInt(pin.number),
      pinHash: pin.hash,
      pinTimestamp: BigInt(pin.timestamp),
      factories: sources.map((d) => d.factory),
    });
    for (const item of sources) {
      const deployed = BigInt(item.firstBlock);
      await db.insert(source).values({
        ...stream,
        sourceId: item.factory,
        family: "clanker",
        version: Number(item.version[1]),
        emitter: item.factory,
        originChain: 8453,
        rpcChain: 8453,
        deploymentBlock: deployed,
        startBlock: BigInt(item.anchor.number),
        endBlock: BigInt(pin.number),
        anchorHash: item.anchor.hash,
        abiRevision: item.version,
      });
    }
  }
  const rows = await db.sql
    .select()
    .from(eventLog)
    .where(
      and(
        eq(eventLog.scopeId, stream.scopeId),
        eq(eventLog.generationId, stream.generationId),
        eq(eventLog.streamId, stream.streamId),
        between(eventLog.blockNumber, fromBlock, block.number),
      ),
    )
    .orderBy(asc(eventLog.blockNumber), asc(eventLog.logIndex));
  const sourceCounts: Record<string, number> = {};
  for (const d of sources) if (d.firstBlock <= height) sourceCounts[d.factory] = 0;
  // Always sample the checkpoint. Also verify all blocks with callbacks and
  // every block whose transport delivered a log, even if no callback ran.
  const groups = new Map<number, RawEvent[]>([[height, []]]);
  for (const n of occupied) if (n >= fromBlock && n <= height) groups.set(n, []);
  for (const row of rows) {
    if (!Object.hasOwn(sourceCounts, row.sourceId)) throw new Error("INVALID_LAUNCH_SOURCE");
    sourceCounts[row.sourceId]++;
    const n = Number(row.blockNumber);
    const group = groups.get(n) ?? [];
    group.push(row);
    groups.set(n, group);
  }
  for (const [n, items] of groups) {
    const header = await projectBlock(db, archive, n, items);
    if (n === height && (header.hash !== block.hash || BigInt(header.timestamp) !== block.timestamp))
      throw new Error("BASE_HEADER_CHANGED");
  }
  const through = { throughBlock: block.number, throughHash: block.hash };
  await db.insert(checkpoint).values({
    ...stream,
    ...through,
    fromBlock,
    throughTimestamp: block.timestamp,
    previousHash: previous?.throughHash ?? null,
    logCount: rows.length,
    sourceCounts,
  });
  const next = { ...through, revision: (previous?.revision ?? 0n) + 1n };
  await db
    .insert(streamHead)
    .values({ ...stream, fromBlock: first, ...next })
    .onConflictDoUpdate(next);
  for (const n of groups.keys()) occupied.delete(n);
}

for (const name of ["BaseInterval:block", "BasePin:block"] as const) {
  ponder.on(name, async ({ event, context }) => {
    if (!base || context.chain?.id !== 8453) throw new Error("WRONG_BASE_CHAIN");
    await advance(context.db, base, event.block);
  });
}
