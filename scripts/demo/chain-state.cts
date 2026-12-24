import fs = require("node:fs");
import { err, ok, type Result } from "@fusion/catalog-contracts";

const KEY = Buffer.from('"traces":[');
const QUOTE = 0x22, BACKSLASH = 0x5c, OPEN = 0x5b, CLOSE = 0x5d;

export interface TraceTrim { transactions: number; before: number; after: number }

/** Where the reader is inside a trace array that is being dropped. */
interface Dropped { depth: number; inString: boolean; escaped: boolean; empty: boolean }

/** Moves past dropped bytes from `at`; returns the index after the closing bracket, or the end of `data`. */
function skipTrace(data: Buffer, at: number, state: Dropped): number {
  for (; at < data.length && state.depth > 0; at++) {
    const byte = data[at];
    if (state.inString) {
      if (state.escaped) state.escaped = false;
      else if (byte === BACKSLASH) state.escaped = true;
      else if (byte === QUOTE) state.inString = false;
    } else if (byte === QUOTE) state.inString = true;
    else if (byte === OPEN) state.depth++;
    else if (byte === CLOSE) state.depth--;
    if (state.depth > 0) state.empty = false;
  }
  return at;
}

/**
 * Empties every transaction's recorded call trace in Anvil's state file, and changes nothing else.
 * Anvil records a full trace per transaction, contract code included, cannot turn that off, and reads the
 * whole file into memory when it starts. Blocks, transactions, receipts and logs do not depend on traces;
 * only tracing a transaction mined before this start loses its data.
 *
 * Runs only while Anvil is stopped. The file is streamed, and replaced only once a complete copy is on disk.
 */
export function trimTraces(file: string, chunkBytes = 1 << 24): Result<TraceTrim, { code: "CHAIN_STATE_INCOMPLETE" }> {
  const next = file + ".next";
  const input = fs.openSync(file, "r"), output = fs.openSync(next, "w", 0o600);
  const chunk = Buffer.alloc(chunkBytes);
  const dropped: Dropped = { depth: 0, inString: false, escaped: false, empty: true };
  let carry = Buffer.alloc(0), last = Buffer.alloc(0), transactions = 0, before = 0, after = 0;
  const write = (bytes: Buffer) => {
    for (let at = 0; at < bytes.length;) at += fs.writeSync(output, bytes, at);
    after += bytes.length;
    if (bytes.length) last = Buffer.from(bytes.subarray(-1));
  };
  try {
    for (let read; (read = fs.readSync(input, chunk, 0, chunk.length, null)) > 0;) {
      before += read;
      const data = Buffer.concat([carry, chunk.subarray(0, read)]);
      carry = Buffer.alloc(0);
      for (let at = 0; at < data.length;) {
        if (dropped.depth > 0) {
          at = skipTrace(data, at, dropped);
          if (dropped.depth > 0) break;
          if (!dropped.empty) transactions++;
          write(Buffer.from("]"));
          continue;
        }
        // Inside a JSON string these quotes would be escaped, so the bytes can only be a real key.
        const key = data.indexOf(KEY, at);
        if (key < 0) {
          // The key may continue in the next chunk.
          const end = Math.max(at, data.length - KEY.length + 1);
          write(data.subarray(at, end));
          carry = Buffer.from(data.subarray(end));
          break;
        }
        write(data.subarray(at, key + KEY.length));
        at = key + KEY.length;
        Object.assign(dropped, { depth: 1, inString: false, escaped: false, empty: true });
      }
    }
    write(carry);
    if (dropped.depth > 0 || last.toString() !== "}") return err({ code: "CHAIN_STATE_INCOMPLETE" });
    fs.fsyncSync(output);
    if (transactions > 0) fs.renameSync(next, file);
    return ok({ transactions, before, after });
  } finally {
    fs.closeSync(input);
    fs.closeSync(output);
    fs.rmSync(next, { force: true });
  }
}
