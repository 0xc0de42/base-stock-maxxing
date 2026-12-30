import { integer, jsonb, numeric, pgTable, text } from "drizzle-orm/pg-core";

// Keep Ponder and its generated registry out of the API bundle. Decimals
// travel as strings so validation precedes conversion to integer units.
const uint = () => numeric({ precision: 78 }).notNull();
const stream = () => ({
  scopeId: text().notNull(),
  generationId: text().notNull(),
  streamId: text().notNull(),
});
const boundary = () => ({
  ...stream(),
  fromBlock: uint(),
  throughBlock: uint(),
  throughHash: text().notNull(),
});

export const streamHead = pgTable("stream_head", {
  ...boundary(),
  revision: uint(),
});
export const checkpoint = pgTable("checkpoint", {
  ...boundary(),
  throughTimestamp: uint(),
  previousHash: text(),
  logCount: integer().notNull(),
  sourceCounts: jsonb().notNull(),
});
export const eventLog = pgTable("event_log", {
  ...stream(),
  eventId: text().notNull(),
  sourceId: text().notNull(),
  blockNumber: uint(),
  blockHash: text().notNull(),
  blockTimestamp: uint(),
  transactionHash: text().notNull(),
  transactionIndex: integer().notNull(),
  logIndex: integer().notNull(),
  emitter: text().notNull(),
  kind: text().notNull(),
  topics: text().array().notNull(),
  data: text().notNull(),
});
