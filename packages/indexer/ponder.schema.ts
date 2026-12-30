import { index, onchainTable, primaryKey, uniqueIndex, type PgColumnsBuilders } from "ponder";

const stream = (t: PgColumnsBuilders) => ({
  scopeId: t.text().notNull(),
  generationId: t.text().notNull(),
  streamId: t.text().notNull(),
});

const boundary = (t: PgColumnsBuilders) => ({
  ...stream(t),
  fromBlock: t.bigint().notNull(),
  throughBlock: t.bigint().notNull(),
  throughHash: t.hex().notNull(),
});

export const source = onchainTable(
  "source",
  (t) => ({
    ...stream(t),
    sourceId: t.text().notNull(),
    family: t.text().notNull(),
    version: t.integer().notNull(),
    emitter: t.hex().notNull(),
    originChain: t.integer().notNull(),
    rpcChain: t.integer().notNull(),
    deploymentBlock: t.bigint().notNull(),
    startBlock: t.bigint().notNull(),
    endBlock: t.bigint(),
    anchorHash: t.hex().notNull(),
    abiRevision: t.text().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.sourceId] }),
  }),
);

// A source declaration alone never signals coverage. Consumers subscribe to
// these rows only after all logs through the committed boundary have landed.
export const streamHead = onchainTable(
  "stream_head",
  (t) => ({
    ...boundary(t),
    revision: t.bigint().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId] }),
  }),
);

export const checkpoint = onchainTable(
  "checkpoint",
  (t) => ({
    ...boundary(t),
    throughTimestamp: t.bigint().notNull(),
    previousHash: t.hex(),
    logCount: t.integer().notNull(),
    sourceCounts: t.jsonb().$type<Record<string, number>>().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.throughBlock] }),
  }),
);

export const eventLog = onchainTable(
  "event_log",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    sourceId: t.text().notNull(),
    blockNumber: t.bigint().notNull(),
    blockHash: t.hex().notNull(),
    blockTimestamp: t.bigint().notNull(),
    transactionHash: t.hex().notNull(),
    transactionIndex: t.integer().notNull(),
    logIndex: t.integer().notNull(),
    emitter: t.hex().notNull(),
    kind: t.text().notNull(),
    topics: t.hex().array().notNull(),
    data: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    position: uniqueIndex("event_position").on(
      t.scopeId,
      t.generationId,
      t.streamId,
      t.blockNumber,
      t.transactionIndex,
      t.logIndex,
    ),
    byTransaction: index("event_transaction").on(t.scopeId, t.generationId, t.streamId, t.transactionHash, t.logIndex),
    byEmitter: index("event_emitter").on(
      t.scopeId,
      t.generationId,
      t.streamId,
      t.emitter,
      t.blockNumber,
      t.transactionIndex,
      t.logIndex,
    ),
  }),
);

export const portfolio = onchainTable(
  "portfolio",
  (t) => ({
    ...stream(t),
    vault: t.hex().notNull(),
    sourceId: t.text().notNull(),
    factory: t.hex().notNull(),
    creator: t.hex().notNull(),
    token: t.hex().notNull(),
    creationEventId: t.hex().notNull(),
    seedEventId: t.hex().notNull(),
    initialShares: t.bigint().notNull(),
    initialSpend: t.bigint().notNull(),
    name: t.text().notNull(),
    symbol: t.text().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault] }),
    creation: uniqueIndex("portfolio_creation").on(t.scopeId, t.generationId, t.streamId, t.creationEventId),
    seed: uniqueIndex("portfolio_seed").on(t.scopeId, t.generationId, t.streamId, t.seedEventId),
  }),
);

export const settlement = onchainTable(
  "settlement",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    vault: t.hex().notNull(),
    kind: t.text().notNull(),
    actor: t.hex().notNull(),
    shares: t.bigint().notNull(),
    quote: t.bigint().notNull(),
    amounts: t.bigint().array().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
  }),
);
