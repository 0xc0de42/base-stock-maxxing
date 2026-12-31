import { err, ok, type Result } from "@fusion/catalog-contracts";
import { numberToHex } from "viem";
import { z } from "zod";
import type { BaseSettings } from "../../settings.js";
import { blockHash } from "../sources.js";
import { deployments, earliestDeploymentBlock } from "./events.js";
import type { Request } from "./archive.js";

export const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/)
  .transform(Number)
  .pipe(z.int().nonnegative());
export const header = z.object({ number: quantity, hash: blockHash, timestamp: quantity, parentHash: blockHash });
export type Header = z.output<typeof header>;
export type Window = {
  start: Header;
  pin: Header;
  hours: number;
  cutoff: number;
  sources: ((typeof deployments)[number] & { anchor: Header })[];
};
export type WindowError = {
  code: "INVALID_BASE_HEADER" | "BASE_PIN_MISMATCH" | "WRONG_BASE_CHAIN" | "ARCHIVE_UNAVAILABLE";
};

// Sampled timestamps must be nondecreasing. Check adjacent hashes, including
// the cutoff predecessor. Comparing <= is essential for repeated timestamps.
export async function resolveWindow(
  { pin, hours }: BaseSettings,
  request: Request,
): Promise<Result<Window, WindowError>> {
  const chain = await request("eth_chainId", []);
  if (chain.kind === "error") return chain;
  if (chain.value !== "0x2105") return err({ code: "WRONG_BASE_CHAIN" });
  const history = new Map<number, Header>();
  async function read(height: number): Promise<Result<Header, WindowError>> {
    const result = await request("eth_getBlockByNumber", [numberToHex(height), false]);
    if (result.kind === "error") return result;
    const parsed = header.safeParse(result.value);
    const invalid = err({ code: "INVALID_BASE_HEADER" } as const);
    if (!parsed.success || parsed.data.number !== height) return invalid;
    const next = parsed.data;
    if (height === pin.blockNumber && next.hash !== pin.blockHash) return err({ code: "BASE_PIN_MISMATCH" });
    for (const previous of history.values()) {
      if (height === previous.number) {
        if (
          next.hash !== previous.hash ||
          next.timestamp !== previous.timestamp ||
          next.parentHash !== previous.parentHash
        )
          return invalid;
        continue;
      }
      const [a, b] = previous.number < height ? [previous, next] : [next, previous];
      if (a.timestamp > b.timestamp || a.hash === b.hash || (a.number + 1 === b.number && a.hash !== b.parentHash))
        return invalid;
    }
    history.set(height, next);
    return ok(next);
  }
  const end = await read(pin.blockNumber);
  if (end.kind === "error") return end;
  const cutoff = end.value.timestamp - hours * 3600;
  let lo = Math.min(earliestDeploymentBlock, pin.blockNumber);
  let hi = pin.blockNumber;
  // Bracket the time cutoff from the pin before searching. Widen the
  // bracket if the source has more blocks in this hour than expected.
  for (let span = 18_000 * hours; hi - lo > span; span *= 2) {
    const height = pin.blockNumber - span;
    const bracket = await read(height);
    if (bracket.kind === "error") return bracket;
    if (bracket.value.timestamp <= cutoff) {
      lo = height + 1;
      break;
    }
  }
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const result = await read(mid);
    if (result.kind === "error") return result;
    if (result.value.timestamp <= cutoff) lo = mid + 1;
    else hi = mid;
  }
  const start = await read(lo);
  if (start.kind === "error") return start;
  if (lo > earliestDeploymentBlock) {
    const predecessor = await read(lo - 1);
    if (predecessor.kind === "error") return predecessor;
    if (predecessor.value.timestamp > cutoff) return err({ code: "INVALID_BASE_HEADER" });
  }
  const sources: Window["sources"] = [];
  for (const deployment of deployments) {
    if (deployment.firstBlock > pin.blockNumber) continue;
    const anchor = deployment.firstBlock <= lo ? start : await read(deployment.firstBlock);
    if (anchor.kind === "error") return anchor;
    sources.push({ ...deployment, anchor: anchor.value });
  }
  const last = await read(pin.blockNumber);
  if (last.kind === "error") return last;
  return ok({
    start: start.value,
    pin: last.value,
    hours,
    cutoff,
    sources,
  });
}
