import { createHash } from "node:crypto";
import { chmod, mkdir, open, rename, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import { accountTrades, tradeTopics, type TradeLog } from "../../../backend/src/assets/basketTrades.js";
import { log } from "../../../packages/indexer/src/creation.js";
import { decodeLocalLog } from "../../../packages/indexer/src/events.js";
import { jsonSetting } from "../../../packages/indexer/src/sources.js";
import {
  checkWindow,
  command,
  eventProof,
  ioFailure,
  legacy,
  readHandoff,
  scope,
  type Checked,
  type Handoff,
} from "./model.mjs";

function selectScope(db: DatabaseSync, expected: Handoff["scope"]): Checked<{ key: string; excludedScopes: number }> {
  const rows = db.prepare("SELECT DISTINCT scope FROM history").all();
  const matches: string[] = [];
  for (const { scope: key } of rows) {
    const decoded = jsonSetting.pipe(scope).safeParse(key);
    if (typeof key === "string" && decoded.success && isDeepStrictEqual(decoded.data, expected)) matches.push(key);
  }
  return matches.length === 1
    ? ok({ key: matches[0], excludedScopes: rows.length - 1 })
    : err({ code: "SCOPE_MISMATCH" });
}

interface ExportReport {
  sha256: string;
  windows: number;
  marks: number;
  events: number;
  excludedScopes: number;
}

async function extract(db: DatabaseSync, output: FileHandle, config: Handoff): Promise<Checked<ExportReport>> {
  const selected = selectScope(db, config.scope);
  if (selected.kind === "error") return selected;
  const digest = createHash("sha256");
  const write = async (record: unknown) => {
    const line = JSON.stringify(record) + "\n";
    digest.update(line);
    await output.writeFile(line);
  };
  await write({ version: 1, scope: config.scope, head: config.head });
  const factories = new Set<string>(config.scope[2]);
  const launches = new Map<string, string>();
  const times = new Map<number, number>();
  const logs: TradeLog[] = [];
  let next = config.scope[3];
  let windows = 0;
  let marks = 0;
  let latestMs = 0;
  const rows = db.prepare("SELECT height,payload FROM history WHERE scope=? ORDER BY height");
  for (const row of rows.iterate(selected.value.key)) {
    const decoded = legacy.safeParse(row.payload);
    if (!decoded.success || decoded.data.head.number !== row.height)
      return err({ code: "INVALID_WINDOW", height: next });
    const { logs: events, ...window } = decoded.data;
    const checked = checkWindow(window, config, next);
    if (checked.kind === "error") return checked;
    const blocks = new Map(window.blocks.map((b) => [b.number, b]));
    if (blocks.size !== new Set(events.map((e) => e.blockNumber)).size)
      return err({ code: "INVALID_WINDOW", height: next });
    events.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    for (const entry of events) {
      const height = entry.blockNumber;
      const block = blocks.get(height);
      const previous = logs.at(-1);
      const parsed = log.safeParse({ ...entry, logIndex: entry.index });
      if (
        !block ||
        block.hash !== entry.blockHash ||
        (previous?.blockNumber === height && previous.index === entry.index) ||
        !tradeTopics.includes(entry.topics[0]) ||
        !parsed.success
      )
        return err({ code: "INVALID_EVENT", height });
      const event = decodeLocalLog(parsed.data);
      if (event.kind === "error") return err({ code: "INVALID_EVENT", height });
      if (event.value.eventName === "PortfolioCreated" && factories.has(parsed.data.address))
        launches.set(event.value.args.vault.toLowerCase(), parsed.data.address);
      logs.push(entry);
      times.set(height, block.timestamp * 1000);
      latestMs = Math.max(latestMs, block.timestamp * 1000);
    }
    for (const mark of window.marks) {
      if (launches.get(mark.address) !== mark.factory)
        return err({ code: "INVALID_BASKET", height: window.head.number, vault: mark.address });
    }
    await write(window);
    marks += window.marks.length;
    windows++;
    next = window.head.number + 1;
  }
  // The legacy scan was global by topic. Only authenticated vaults and
  // factories can participate in its seed/settlement accounting.
  const scoped = logs.filter(
    ({ address }) => factories.has(address.toLowerCase()) || launches.has(address.toLowerCase()),
  );
  const ledger = accountTrades(scoped, factories, times, latestMs);
  if (!windows || ledger.kind === "error") return err({ code: "INVALID_EVENT" });
  await write(eventProof(scoped));
  await output.sync();
  return ok({
    sha256: digest.digest("hex"),
    windows,
    marks,
    events: scoped.length,
    excludedScopes: selected.value.excludedScopes,
  });
}

// This standalone command is the only code that opens a legacy journal.
// The backup API reads committed WAL pages from the source connection.
export async function exportMarks(source: string, handoff: string, directory: string): Promise<Checked<ExportReport>> {
  const config = await readHandoff(handoff);
  if (config.kind === "error") return config;
  const snapshot = join(directory, "history.sqlite");
  const pending = join(directory, "unverified.ndjson");
  try {
    await mkdir(directory, { mode: 0o700 });
    const input = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(input, snapshot);
      await chmod(snapshot, 0o600);
    } finally {
      input.close();
    }
    const db = new DatabaseSync(snapshot, { readOnly: true });
    let result: Checked<ExportReport>;
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      if (
        db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
        db.prepare("SELECT type FROM sqlite_schema WHERE name='history'").get()?.type !== "table"
      )
        return err({ code: "INVALID_WINDOW" });
      const file = await open(pending, "wx", 0o600);
      try {
        result = await extract(db, file, config.value);
      } finally {
        await file.close();
      }
    } finally {
      db.close();
    }
    if (result.kind === "ok") await rename(pending, join(directory, "marks.ndjson"));
    return result;
  } catch (cause) {
    return ioFailure(cause);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await command(async () => {
    const [, , source, handoff, directory] = process.argv;
    if (!source || !handoff || !directory || process.argv.length !== 5) return err({ code: "INVALID_ARGUMENTS" });
    return exportMarks(source, handoff, directory);
  });
