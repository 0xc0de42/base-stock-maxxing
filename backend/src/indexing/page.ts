import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { encodeAbiParameters, keccak256 } from "viem/utils";
import {
  sameScope,
  type Checkpoint,
  type Cursor,
  type EventLog,
  type Head,
  type Outcome,
  type Page,
  type Position,
} from "./model.js";
import type { PonderReader } from "./ponder.js";

type PageReader = Pick<PonderReader, "checkpoint" | "logs">;

function validIdentity(log: EventLog): boolean {
  const encoded = encodeAbiParameters(
    [{ type: "string" }, { type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }],
    [log.scopeId, log.blockHash, log.transactionHash, log.emitter, BigInt(log.logIndex)],
  );
  return log.eventId === keccak256(encoded);
}

// The V5 slice stores only deposits from the creation receipt and their
// factory logs. Projection links are also checked against the published view.
function validateGroups(
  target: Checkpoint,
  logs: EventLog[],
  after: Option<Position>,
  maxGroupSize: number,
): Outcome<void> {
  const seen = new Set<string>();
  let previous: EventLog | undefined;
  let size = 0;
  let seeds = 0;
  for (const log of logs) {
    if (
      !sameScope(log, target) ||
      log.blockNumber !== target.throughBlock ||
      log.blockTimestamp !== target.throughTimestamp ||
      log.blockHash !== target.throughHash ||
      target.sourceCounts[log.sourceId] !== target.logCount ||
      !validIdentity(log) ||
      (after.kind === "some" &&
        (log.transactionIndex <= after.value.transactionIndex || log.logIndex <= after.value.logIndex)) ||
      (previous && (log.transactionIndex < previous.transactionIndex || log.logIndex <= previous.logIndex))
    )
      return err({ code: "INVALID_PAGE" });

    if (previous?.transactionIndex !== log.transactionIndex) {
      if (seeds !== 0 || seen.has(log.transactionHash)) return err({ code: "INVALID_PAGE" });
      seen.add(log.transactionHash);
      size = 0;
    } else if (previous.transactionHash !== log.transactionHash) return err({ code: "INVALID_PAGE" });

    if (++size > maxGroupSize) return err({ code: "GROUP_TOO_LARGE" });
    if (log.kind === "Deposited") seeds++;
    else if (--seeds < 0 || log.emitter !== log.sourceId) return err({ code: "INVALID_PAGE" });
    previous = log;
  }
  return seeds === 0 ? ok(undefined) : err({ code: "INVALID_PAGE" });
}

async function readGroups(
  reader: PageReader,
  target: Checkpoint,
  after: Option<Position>,
  pageSize: number,
  maxGroupSize: number,
): Promise<Outcome<{ logs: EventLog[]; more: boolean }>> {
  if (target.logCount === 0) return ok({ logs: [], more: false });
  const first = await reader.logs(target.throughBlock, after, pageSize + 1);
  if (first.kind === "error") return first;
  const logs = first.value.slice(0, pageSize);
  const lookahead = first.value[pageSize];
  const last = logs.at(-1);
  if (!lookahead || !last) return ok({ logs, more: false });
  if (lookahead.transactionIndex !== last.transactionIndex) return ok({ logs, more: true });

  // A second bounded keyset read finishes just this transaction. No partial
  // transaction becomes durable, even when a page contains a single row.
  const size = logs.filter((log) => log.transactionIndex === last.transactionIndex).length;
  if (size >= maxGroupSize) return err({ code: "GROUP_TOO_LARGE" });
  const tail = await reader.logs(target.throughBlock, some(last), maxGroupSize - size + 1);
  if (tail.kind === "error") return tail;
  if (tail.value[0]?.eventId !== lookahead.eventId) return err({ code: "STALE_BATCH" });
  for (const row of tail.value) {
    if (row.transactionIndex !== last.transactionIndex) return ok({ logs, more: true });
    logs.push(row);
  }
  return ok({ logs, more: false });
}

export async function readPage(
  reader: PageReader,
  head: Head,
  cursor: Cursor,
  pageSize: number,
  maxGroupSize: number,
): Promise<Outcome<Page>> {
  const block = cursor.through.kind === "some" ? cursor.through.value.block + 1n : head.fromBlock;
  const selected = await reader.checkpoint(block);
  if (selected.kind === "error") return selected;
  const target = selected.value;
  const previous = cursor.through.kind === "some" ? cursor.through.value.hash : null;
  if (
    block > head.throughBlock ||
    target.previousHash !== previous ||
    (block === head.throughBlock && head.throughHash !== target.throughHash) ||
    (cursor.partial.kind === "some" &&
      (cursor.partial.value.block !== block || cursor.partial.value.hash !== target.throughHash))
  )
    return err({ code: "STALE_BATCH" });

  const result = await readGroups(reader, target, cursor.partial, pageSize, maxGroupSize);
  if (result.kind === "error") return result;
  const { logs, more } = result.value;
  const valid = validateGroups(target, logs, cursor.partial, maxGroupSize);
  if (valid.kind === "error") return valid;
  const consumed = logs.length + (cursor.partial.kind === "some" ? cursor.partial.value.consumed : 0);
  if (more ? consumed >= target.logCount : consumed !== target.logCount) return err({ code: "COVERAGE_GAP" });

  const checked = await reader.checkpoint(block);
  if (checked.kind === "error") return checked;
  const current = checked.value;
  if (
    current.throughHash !== target.throughHash ||
    current.throughTimestamp !== target.throughTimestamp ||
    current.previousHash !== previous ||
    current.logCount !== target.logCount ||
    Object.keys(current.sourceCounts)[0] !== Object.keys(target.sourceCounts)[0]
  )
    return err({ code: "STALE_BATCH" });

  const last = logs.at(-1);
  const partial =
    more && last
      ? some({
          block,
          hash: target.throughHash,
          transactionIndex: last.transactionIndex,
          logIndex: last.logIndex,
          consumed,
        })
      : none<never>();
  return ok({ target, logs, partial });
}
