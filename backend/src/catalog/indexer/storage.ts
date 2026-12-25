import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  addressSchema,
  err,
  hashSchema,
  none,
  ok,
  pairTypeSchema,
  some,
  uint256Schema,
} from "@fusion/catalog-contracts";
import { z } from "zod";
import type {
  ApprovedLaunch,
  BlockRange,
  Checkpoint,
  ClankerIndex,
  ExcludedReceipt,
  ClankerLaunch,
  IndexResult,
  LaunchFilter,
} from "./contract";
import { deployments, earliestDeploymentBlock } from "./events";
import { routePassSchema, routePassStore } from "./routePasses";
import { BASE_CHAIN_ID } from "../../config/constants";

const pairColumn = "pairType TEXT CHECK(pairType IN ('USDC','WETH','OTHER'))";
const schema =
  `
  PRAGMA journal_mode=WAL;
  PRAGMA busy_timeout=3000;
  CREATE TABLE IF NOT EXISTS state (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, floor INTEGER NOT NULL,
    target INTEGER, retries INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO state VALUES(1,0,0,NULL,0);
  CREATE TABLE IF NOT EXISTS launches (
    chainId INTEGER NOT NULL CHECK(chainId=8453), token TEXT NOT NULL, factory TEXT NOT NULL,
    version TEXT NOT NULL, blockNumber INTEGER NOT NULL, blockHash TEXT NOT NULL,
    transactionHash TEXT NOT NULL, transactionIndex INTEGER NOT NULL, logIndex INTEGER NOT NULL,
    name TEXT, symbol TEXT, positionId TEXT, normalizedName TEXT NOT NULL,
    normalizedSymbol TEXT NOT NULL, revision INTEGER NOT NULL, ${pairColumn},
    UNIQUE(chainId,blockHash,logIndex)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS position ON launches(blockNumber DESC,transactionIndex DESC,logIndex DESC,token);
  CREATE INDEX IF NOT EXISTS address ON launches(token,revision);
  CREATE INDEX IF NOT EXISTS name ON launches(normalizedName,token);
  CREATE INDEX IF NOT EXISTS ticker ON launches(normalizedSymbol,token);
  CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(token,normalizedName,normalizedSymbol,
    content='launches', tokenize='trigram case_sensitive 1');
  CREATE TRIGGER IF NOT EXISTS added AFTER INSERT ON launches BEGIN
    INSERT INTO terms(rowid,token,normalizedName,normalizedSymbol)
      VALUES(new.rowid,new.token,new.normalizedName,new.normalizedSymbol);
  END;
  CREATE TRIGGER IF NOT EXISTS removed AFTER DELETE ON launches BEGIN
    INSERT INTO terms(terms,rowid,token,normalizedName,normalizedSymbol)
      VALUES('delete',old.rowid,old.token,old.normalizedName,old.normalizedSymbol);
  END;
  CREATE TABLE IF NOT EXISTS checkpoints(start INTEGER NOT NULL, end INTEGER PRIMARY KEY, hash TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS coverage(start INTEGER PRIMARY KEY, end INTEGER NOT NULL UNIQUE) STRICT;
  CREATE TABLE IF NOT EXISTS failures(start INTEGER PRIMARY KEY, end INTEGER NOT NULL, reason TEXT NOT NULL, retryAt INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS exclusions(transactionHash TEXT PRIMARY KEY, blockNumber INTEGER NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('NO_LAUNCH','BELOW_START'))) STRICT;
  CREATE TEMP TABLE approved(token TEXT PRIMARY KEY, transactionHash TEXT NOT NULL) STRICT;
` + routePassSchema;

/** Files written before the pair column existed get it empty. The pair backfill fills it. */
function migrate(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('launches') WHERE name='pairType'").get())
    db.exec("ALTER TABLE launches ADD COLUMN " + pairColumn);
  db.exec("CREATE INDEX IF NOT EXISTS unpaired ON launches(blockNumber DESC) WHERE pairType IS NULL");
}

const height = z.number().int().nonnegative();
const rowSchema = z.object({
  chainId: z.literal(BASE_CHAIN_ID),
  token: addressSchema,
  factory: addressSchema,
  version: z.string(),
  blockNumber: height,
  blockHash: hashSchema,
  transactionHash: hashSchema,
  transactionIndex: height,
  logIndex: height,
  name: z.string().min(1).max(256).nullable(),
  symbol: z.string().min(1).max(64).nullable(),
  positionId: uint256Schema.nullable(),
  pairType: pairTypeSchema.nullable(),
});
const optional = <T>(value: T | null) => (value === null ? none<T>() : some(value));
function readLaunch(input: unknown): IndexResult<ClankerLaunch> {
  const parsed = rowSchema.safeParse(input);
  if (!parsed.success) return err({ code: "STORAGE", cause: parsed.error });
  const row = parsed.data;
  const deployment = deployments.find((d) => d.version === row.version && d.factory === row.factory);
  if (!deployment) {
    const cause = new Error(`A stored launch has an unknown factory: ${row.version} ${row.factory}`);
    return err({ code: "STORAGE", cause });
  }
  return ok({
    ...row,
    version: deployment.version,
    name: optional(row.name),
    symbol: optional(row.symbol),
    positionId: optional(row.positionId),
    pairType: optional(row.pairType),
  });
}

function validExclusion({ transactionHash, blockNumber, reason }: ExcludedReceipt, fromBlock: number): boolean {
  return (
    hashSchema.safeParse(transactionHash).success &&
    Number.isSafeInteger(blockNumber) &&
    blockNumber >= 0 &&
    (reason === "NO_LAUNCH" || blockNumber < fromBlock)
  );
}

/** Rows below `fromBlock` (from an index opened with an earlier start block) stay in the file
 * but are never reported as coverage or rescanned, and only approved ones are listed or counted. */
function repository(db: DatabaseSync, fromBlock: number, approved: readonly ApprovedLaunch[]): ClankerIndex {
  const approvals = new Map(approved.map((entry) => [entry.token.toLowerCase(), entry.transactionHash.toLowerCase()]));
  const approve = db.prepare("INSERT INTO temp.approved VALUES(?,?)");
  for (const [token, transactionHash] of approvals) approve.run(token, transactionHash);
  const accepts: ClankerIndex["accepts"] = ({ token, transactionHash, blockNumber }) =>
    blockNumber >= fromBlock || approvals.get(token.toLowerCase()) === transactionHash.toLowerCase();
  // The SQL form of `accepts`. `fromBlock` is a validated integer.
  const listed = (row: string) => `(${row}.blockNumber>=${fromBlock} OR EXISTS (SELECT 1 FROM temp.approved a
    WHERE a.token=${row}.token AND a.transactionHash=${row}.transactionHash))`;
  function read<T>(work: () => IndexResult<T>): IndexResult<T> {
    try {
      return work();
    } catch (cause) {
      return err({ code: "STORAGE", cause });
    }
  }
  function write(work: () => IndexResult<void>): IndexResult<void> {
    return read(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec(result.kind === "ok" ? "COMMIT" : "ROLLBACK");
        return result;
      } catch (cause) {
        try {
          db.exec("ROLLBACK");
          // expected: SQLite ends the transaction itself after some failures, such as a full disk
        } catch {}
        return err({ code: "STORAGE", cause });
      }
    });
  }
  const state = db.prepare("SELECT * FROM state WHERE id=1");
  const insert = db.prepare(`INSERT INTO launches (chainId,token,factory,version,blockNumber,blockHash,transactionHash,
      transactionIndex,logIndex,name,symbol,positionId,normalizedName,normalizedSymbol,revision,pairType)
    VALUES (8453,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(chainId,blockHash,logIndex) DO NOTHING`);
  const previous = db.prepare("SELECT * FROM launches WHERE chainId=8453 AND blockHash=? AND logIndex=?");

  function cover({ from, to, hash }: Checkpoint): void {
    db.prepare(
      `INSERT INTO checkpoints VALUES(?,?,?)
      ON CONFLICT(end) DO UPDATE SET start=MIN(start,excluded.start),hash=excluded.hash`,
    ).run(from, to, hash);
    const neighbors = db
      .prepare("SELECT min(start) AS lo,max(end) AS hi FROM coverage WHERE end>=? AND start<=?")
      .get(from - 1, to + 1);
    db.prepare("DELETE FROM coverage WHERE end>=? AND start<=?").run(from - 1, to + 1);
    const start = Math.min(from, Number(neighbors?.lo ?? from)),
      end = Math.max(to, Number(neighbors?.hi ?? to));
    db.prepare("INSERT INTO coverage VALUES(?,?)").run(start, end);
    db.prepare("DELETE FROM failures WHERE start>=? AND end<=?").run(start, end);
  }

  // Every event remains addressable. Only the first observation of each identity is
  // displayed. A later discovery cannot change the position of an existing snapshot.
  function query<T>(
    filter: LaunchFilter,
    select: (where: string, args: SQLInputValue[]) => IndexResult<T>,
  ): IndexResult<T> {
    return read(() => {
      const { revision, exclude = [] } = filter;
      if (filter.preferThroughBlock !== undefined && !Number.isSafeInteger(filter.preferThroughBlock))
        return err({ code: "INVALID_QUERY" });
      const current = state.get();
      if (!Number.isSafeInteger(revision) || revision < Number(current?.floor) || revision > Number(current?.revision))
        return err({ code: "STALE_REVISION" });
      const needle = filter.search.trim().toLowerCase();
      if (needle.includes("\0")) return err({ code: "INVALID_QUERY" });
      const conditions = [
        "revision<=?",
        listed("launches"),
        `rowid=(SELECT rowid FROM launches o WHERE o.token=launches.token AND ${listed("o")} ORDER BY revision,rowid LIMIT 1)`,
      ];
      const args: SQLInputValue[] = [revision];
      if (exclude.length) {
        conditions.push("token NOT IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify(exclude.map((address) => address.toLowerCase())));
      }
      if (addressSchema.safeParse(needle).success) {
        conditions.push("token=?");
        args.push(needle);
      } else if (Array.from(needle).length >= 3) {
        conditions.push("rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)");
        args.push('"' + needle.replaceAll('"', '""') + '"');
      } else if (needle) {
        conditions.push("(instr(token,?) OR instr(normalizedName,?) OR instr(normalizedSymbol,?))");
        args.push(needle, needle, needle);
      }
      return select(conditions.join(" AND "), args);
    });
  }
  function rows(sql: string, args: SQLInputValue[]): IndexResult<ClankerLaunch[]> {
    const launches: ClankerLaunch[] = [];
    for (const value of db.prepare(sql).all(...args)) {
      const launch = readLaunch(value);
      if (launch.kind === "error") return launch;
      launches.push(launch.value);
    }
    return ok(launches);
  }
  const earlierPosition = `((blockNumber,transactionIndex,logIndex)>(?,?,?) OR
    ((blockNumber,transactionIndex,logIndex)=(?,?,?) AND token<?))`;
  return {
    fromBlock,
    accepts,
    routePasses: (deploymentId) => routePassStore(db, deploymentId),
    close: () => read(() => ok(db.close())),
    reader: {
      status: () =>
        read(() => {
          const s = state.get();
          const target = s?.target == null ? null : Number(s.target);
          const earliest = db.prepare("SELECT end FROM coverage WHERE start<=? AND end>=?").get(fromBlock, fromBlock);
          const through = earliest ? Number(earliest.end) : null;
          const gapStart = through === null ? fromBlock : through + 1;
          const next = db.prepare("SELECT start FROM coverage WHERE start>? ORDER BY start LIMIT 1").get(gapStart);
          const last = db.prepare("SELECT max(end) AS end FROM coverage WHERE end>=?").get(fromBlock)?.end;
          const newest = last == null ? null : Number(last);
          const complete = target !== null && through !== null && through >= target;
          const gapEnd = next ? Number(next.start) - 1 : target;
          return ok({
            revision: Number(s?.revision),
            total: Number(
              db.prepare(`SELECT count(DISTINCT token) n FROM launches WHERE ${listed("launches")}`).get()?.n,
            ),
            retries: Number(s?.retries),
            failedRanges: Number(db.prepare("SELECT count(*) n FROM failures WHERE end>=?").get(fromBlock)?.n),
            coveredRanges: db
              .prepare("SELECT max(start,?) AS start,end FROM coverage WHERE end>=? ORDER BY start")
              .all(fromBlock, fromBlock)
              .map((row) => ({ start: Number(row.start), end: Number(row.end) })),
            failures: db
              .prepare("SELECT * FROM failures WHERE end>=? ORDER BY start")
              .all(fromBlock)
              .map((row) => ({
                start: Number(row.start),
                end: Number(row.end),
                reason: String(row.reason),
                retryAt: Number(row.retryAt),
              })),
            complete,
            target: optional(target),
            newest: optional(newest),
            contiguousThrough: optional(through),
            oldestGap: complete || gapEnd === null || gapEnd < gapStart ? none() : some({ from: gapStart, to: gapEnd }),
            lag: target === null || newest === null ? none() : some(Math.max(0, target - newest)),
          });
        }),
      count: (filter) =>
        query(filter, (where, args) =>
          ok(Number(db.prepare("SELECT count(*) n FROM launches WHERE " + where).get(...args)?.n)),
        ),
      beforeName: (filter, name, address) =>
        query(filter, (where, args) => {
          const row = db
            .prepare(`SELECT count(*) n FROM launches WHERE ${where} AND (normalizedName,token)<(?,?)`)
            .get(...args, name.toLowerCase(), address.toLowerCase());
          return ok(Number(row?.n));
        }),
      beforePosition: (filter, anchor) =>
        query(filter, (where, args) => {
          const key = [anchor.blockNumber, anchor.transactionIndex, anchor.logIndex];
          const row = db
            .prepare(`SELECT count(*) n FROM launches WHERE ${where} AND ${earlierPosition}`)
            .get(...args, ...key, ...key, anchor.token.toLowerCase());
          return ok(Number(row?.n));
        }),
      position: (filter, address) =>
        query(filter, (where, args) => {
          const anchor = db
            .prepare(`SELECT * FROM launches WHERE ${where} AND token=?`)
            .get(...args, address.toLowerCase());
          if (!anchor) return ok(none<number>());
          const nameOrder = filter.sort === "name";
          const earlier = nameOrder ? "(normalizedName,token)<(?,?)" : earlierPosition;
          const position = [anchor.blockNumber, anchor.transactionIndex, anchor.logIndex];
          const key = nameOrder ? [anchor.normalizedName, anchor.token] : [...position, ...position, anchor.token];
          const fork = filter.preferThroughBlock;
          const prefer = !nameOrder && fork !== undefined;
          const earlierInDiscovery = prefer ? `((blockNumber<=?)>? OR ((blockNumber<=?)=? AND ${earlier}))` : earlier;
          const group = prefer && Number(anchor.blockNumber) <= fork ? 1 : 0;
          const prefix = prefer ? [fork, group, fork, group] : [];
          const row = db
            .prepare(`SELECT count(*) n FROM launches WHERE ${where} AND ${earlierInDiscovery}`)
            .get(...args, ...prefix, ...key);
          return ok(some(Number(row?.n)));
        }),
      search: (filter) =>
        query(filter, (where, args) => {
          const { offset, limit, sort, throughBlock } = filter;
          if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
            return err({ code: "INVALID_QUERY" });
          if (throughBlock !== undefined) {
            if (!Number.isSafeInteger(throughBlock) || throughBlock < 0) return err({ code: "INVALID_QUERY" });
            where += " AND blockNumber<=?";
            args.push(throughBlock);
          }
          const fork = filter.preferThroughBlock;
          const priority = sort !== "name" && fork !== undefined ? "(blockNumber<=?) DESC," : "";
          if (priority && fork !== undefined) args.push(fork);
          const order =
            sort === "name"
              ? "normalizedName,token"
              : priority + "blockNumber DESC,transactionIndex DESC,logIndex DESC,token";
          return rows(`SELECT * FROM launches WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, [
            ...args,
            limit,
            offset,
          ]);
        }),
      lookup: (revision, addresses) =>
        query({ revision, search: "" }, (where, args) =>
          rows(`SELECT * FROM launches WHERE ${where} AND token IN (SELECT value FROM json_each(?))`, [
            ...args,
            JSON.stringify(addresses.map((address) => address.toLowerCase())),
          ]),
        ),
    },
    record: (launches, checkpoint) =>
      write(() => {
        if (
          checkpoint &&
          (checkpoint.from > checkpoint.to ||
            checkpoint.from < fromBlock ||
            !hashSchema.safeParse(checkpoint.hash).success)
        )
          return err({ code: "INVALID_QUERY" });
        if (!launches.every(accepts)) return err({ code: "INVALID_QUERY" });
        const revision = Number(state.get()?.revision) + 1;
        let changed = false;
        for (const launch of launches) {
          const {
            token,
            factory,
            version,
            blockNumber,
            blockHash,
            transactionHash,
            transactionIndex,
            logIndex,
            positionId,
            pairType,
          } = launch;
          if (
            checkpoint &&
            (blockNumber < checkpoint.from ||
              blockNumber > checkpoint.to ||
              (blockNumber === checkpoint.to && blockHash !== checkpoint.hash))
          )
            return err({ code: "REORG" });
          const name = launch.name.kind === "some" ? launch.name.value : null;
          const symbol = launch.symbol.kind === "some" ? launch.symbol.value : null;
          const saved = insert.run(
            token.toLowerCase(),
            factory,
            version,
            blockNumber,
            blockHash,
            transactionHash,
            transactionIndex,
            logIndex,
            name,
            symbol,
            positionId.kind === "some" ? positionId.value : null,
            (name ?? token).toLowerCase(),
            (symbol ?? "").toLowerCase(),
            revision,
            pairType.kind === "some" ? pairType.value : null,
          );
          if (saved.changes) changed = true;
          else {
            const old = previous.get(blockHash, logIndex);
            if (
              old?.token !== token.toLowerCase() ||
              old.factory !== factory ||
              old.blockNumber !== blockNumber ||
              old.transactionHash !== transactionHash ||
              old.transactionIndex !== transactionIndex
            )
              return err({ code: "CONFLICTING_EVENT" });
          }
        }
        if (changed) db.prepare("UPDATE state SET revision=?").run(revision);
        if (checkpoint) cover(checkpoint);
        return ok(undefined);
      }),
    unpaired: (limit, skip) =>
      read(() =>
        rows(
          `SELECT * FROM launches WHERE pairType IS NULL AND ${listed("launches")}
      AND token NOT IN (SELECT value FROM json_each(?)) ORDER BY blockNumber DESC LIMIT ?`,
          [JSON.stringify(skip), limit],
        ),
      ),
    savePair: ({ blockHash, logIndex }, pairType) =>
      read(() => {
        db.prepare("UPDATE launches SET pairType=? WHERE chainId=8453 AND blockHash=? AND logIndex=?").run(
          pairType,
          blockHash,
          logIndex,
        );
        return ok(undefined);
      }),
    exclude: (receipts) =>
      write(() => {
        const upsert = db.prepare(`INSERT INTO exclusions VALUES(?,?,?)
        ON CONFLICT(transactionHash) DO UPDATE SET blockNumber=excluded.blockNumber,reason=excluded.reason`);
        for (const receipt of receipts) {
          if (!validExclusion(receipt, fromBlock)) return err({ code: "INVALID_QUERY" });
          upsert.run(receipt.transactionHash.toLowerCase(), receipt.blockNumber, receipt.reason);
        }
        return ok(undefined);
      }),
    // A lowered start block or a new approval brings BELOW_START receipts back into scope.
    excluded: (hashes) =>
      read(() =>
        ok(
          new Set(
            db
              .prepare(
                `SELECT transactionHash FROM exclusions
      WHERE transactionHash IN (SELECT value FROM json_each(?)) AND (reason='NO_LAUNCH' OR (blockNumber<?
        AND transactionHash NOT IN (SELECT transactionHash FROM temp.approved)))`,
              )
              .all(JSON.stringify(hashes.map((hash) => hash.toLowerCase())), fromBlock)
              .map((row) => String(row.transactionHash)),
          ),
        ),
      ),
    latest: () =>
      read(() => {
        const last = db
          .prepare(
            `SELECT start,end,hash FROM (
        SELECT start,end,hash FROM checkpoints UNION ALL
        SELECT blockNumber,blockNumber,blockHash FROM launches
      ) WHERE end>=? ORDER BY end DESC,start LIMIT 1`,
          )
          .get(fromBlock);
        return ok(last ? some({ from: Number(last.start), to: Number(last.end), hash: String(last.hash) }) : none());
      }),
    rewind: (from) =>
      write(() => {
        db.prepare("DELETE FROM launches WHERE blockNumber>=?").run(from);
        db.prepare("DELETE FROM checkpoints WHERE end>=?").run(from);
        db.prepare("DELETE FROM coverage WHERE start>=?").run(from);
        db.prepare("UPDATE coverage SET end=? WHERE end>=?").run(from - 1, from);
        db.prepare("DELETE FROM failures WHERE end>=?").run(from);
        db.prepare("DELETE FROM exclusions WHERE blockNumber>=?").run(from);
        db.exec("UPDATE state SET revision=revision+1,floor=revision+1");
        return ok(undefined);
      }),
    observeHead: (target) =>
      read(() => {
        db.prepare("UPDATE state SET target=?").run(target);
        return ok(undefined);
      }),
    failed: ({ from, to }, reason, retryAt) =>
      write(() => {
        db.prepare("INSERT OR REPLACE INTO failures VALUES(?,?,?,?)").run(from, to, reason.code, retryAt);
        db.exec("UPDATE state SET retries=retries+1");
        return ok(undefined);
      }),
    nextRange: (width, priorityBlock, now) =>
      read(() => {
        const target = Number(state.get()?.target);
        const occupied = db
          .prepare(
            `SELECT start,end FROM coverage UNION ALL
        SELECT start,end FROM failures WHERE retryAt>? ORDER BY end DESC`,
          )
          .all(now);
        const gap = (high: number): BlockRange | undefined => {
          let to = high;
          for (const segment of occupied) {
            if (to < fromBlock) return undefined;
            if (Number(segment.start) > to) continue;
            if (Number(segment.end) < to)
              return { from: Math.max(Number(segment.end) + 1, to - width + 1, fromBlock), to };
            to = Number(segment.start) - 1;
          }
          return to >= fromBlock ? { from: Math.max(fromBlock, to - width + 1), to } : undefined;
        };
        const oldest = db.prepare("SELECT min(start) AS oldest FROM coverage WHERE end>=?").get(fromBlock)?.oldest;
        const selected =
          priorityBlock === "historical"
            ? (gap(Number(oldest ?? target + 1) - 1) ?? gap(target))
            : gap(Math.min(target, priorityBlock));
        return ok(selected ? some(selected) : none());
      }),
  };
}

function createDirectory(path: string): IndexResult<void> {
  try {
    mkdirSync(path, { recursive: true });
    return ok(undefined);
  } catch (error) {
    // The file system's message names the path, which is a setting. Its code doesn't.
    const reason = error instanceof Error && "code" in error ? String(error.code) : "unknown";
    return err({ code: "STORAGE", cause: new Error("Can't create the index directory: " + reason) });
  }
}

/** `fromBlock` is the validated index start block (see `indexStartBlock`). `approved` launches
 * are accepted below it. */
export function openClankerIndex(
  path: string,
  fromBlock: number,
  approved: readonly ApprovedLaunch[] = [],
): IndexResult<ClankerIndex> {
  if (!Number.isSafeInteger(fromBlock) || fromBlock < earliestDeploymentBlock) return err({ code: "INVALID_QUERY" });
  const directory = path === ":memory:" ? ok(undefined) : createDirectory(dirname(path));
  if (directory.kind === "error") return directory;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    db.exec(schema);
    migrate(db);
    return ok(repository(db, fromBlock, approved));
  } catch (cause) {
    db?.close();
    return err({ code: "STORAGE", cause });
  }
}
