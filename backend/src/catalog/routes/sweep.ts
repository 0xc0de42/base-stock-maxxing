import { addressSchema, none, some, type Option, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../../packages/fusion-read/src/types";
import type { ClankerLaunch, ClankerReader, IndexError } from "../indexer/contract";

export interface RouteCandidates {
  block: Option<Pick<BlockRef, "number" | "hash">>;
  addresses: readonly string[];
}

type Failure = Exclude<RouteStatus, { status: "ready" }>;
export interface RouteReads {
  forkBlock: number;
  busy(): boolean;
  head(): Promise<Result<BlockRef, Failure>>;
  probe(launch: ClankerLaunch, block: BlockRef): Promise<Result<unknown, Failure>>;
}

const batchSize = 32;
const maxHints = 150;
const maxCandidates = 50;
const lifetime = 120_000;
const retryDelays = [10_000, 30_000];
type Observation = { until: number } & ({ kind: "candidate" | "unavailable" } | { kind: "retry"; attempts: number });

/** A single read-only worker. Hints only influence priority. Every probe needs
 * a canonical indexed launch and runs under the same fixed demo policy. */
export function startRouteSweep(reader: ClankerReader, reads: RouteReads, report: (error: IndexError) => void) {
  const exact = new Set<string>();
  const visible = new Set<string>();
  const observed = new Map<string, Observation>();
  let head: BlockRef | undefined;
  let revision = 0;
  let offset = 0;
  let page: ClankerLaunch[] = [];
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active = Promise.resolve();

  function reset() {
    head = undefined;
    observed.clear();
    page = [];
    offset = 0;
  }
  function canonical(): boolean {
    // A rewind invalidates every prior revision, including in-flight checks.
    const check = reader.lookup(revision, []);
    if (check.kind === "ok") return true;
    reset();
    report(check.error);
    return false;
  }
  function candidates(): RouteCandidates {
    if (stopped || !head || !canonical()) return { block: none(), addresses: [] };
    const now = Date.now();
    const addresses = [...observed].filter(([, value]) => value.kind === "candidate" && value.until > now)
      .slice(-maxCandidates).reverse().map(([token]) => token);
    return { block: some({ number: head.number, hash: head.hash }), addresses };
  }
  function prioritize(addresses: readonly string[], priority: "exact" | "visible" = "visible") {
    if (stopped) return;
    const hints = priority === "exact" ? exact : visible;
    for (const address of addresses.slice(0, maxHints)) {
      if (hints.size >= maxHints) break;
      if (addressSchema.safeParse(address).success) hints.add(address.toLowerCase());
    }
  }

  function next(now: number): ClankerLaunch | undefined {
    const due = (token: string) => (observed.get(token)?.until ?? 0) <= now;
    const retries = [...observed].filter(([, entry]) => entry.kind === "retry" && entry.until <= now).map(([token]) => token);
    const hints = [...new Set([...exact, ...retries, ...visible])].filter(due);
    if (hints.length || !page.length) {
      const status = reader.status();
      if (status.kind === "error") { report(status.error); return; }
      revision = status.value.revision;
    }
    if (hints.length) {
      const result = reader.lookup(revision, hints);
      if (result.kind === "error") { report(result.error); return; }
      const indexed = new Map(result.value.map(launch => [launch.token, launch]));
      for (const token of hints) {
        exact.delete(token);
        visible.delete(token);
        const launch = indexed.get(token);
        if (launch && launch.chainId === 8453 && launch.blockNumber <= reads.forkBlock) return launch;
      }
    }
    if (!page.length) {
      const result = reader.search({ revision, search: "", offset, limit: batchSize, throughBlock: reads.forkBlock });
      if (result.kind === "error") { report(result.error); return; }
      page = result.value;
      offset = page.length < batchSize ? 0 : offset + batchSize;
    }
    while (page.length) {
      const launch = page.shift();
      if (launch && launch.chainId === 8453 && launch.blockNumber <= reads.forkBlock && due(launch.token)) return launch;
    }
  }

  async function tick(): Promise<void> {
    if (reads.busy()) return;
    const block = await reads.head();
    if (stopped) return;
    if (block.kind === "error") {
      reset();
      report({ code: block.error.reason === "WRONG_DEPLOYMENT" ? "WRONG_CHAIN" : "RPC_FAILURE" });
      return;
    }
    if (head && (block.value.hash !== head.hash || block.value.number !== head.number || !canonical())) reset();
    head = block.value;
    if (reads.busy()) return;
    const launch = next(Date.now());
    if (!launch) return;
    const result = await reads.probe(launch, block.value);
    if (stopped || !head || !canonical()) return;
    const token = launch.token;
    const prior = observed.get(token);
    const attempts = prior?.kind === "retry" ? prior.attempts : 0;
    observed.delete(token);
    if (observed.size >= 256) {
      const oldest = observed.keys().next();
      if (!oldest.done) observed.delete(oldest.value);
    }
    if (result.kind === "error" && result.error.status === "retry") {
      if (result.error.reason === "BLOCK_REPLACED") { reset(); return; }
      if (attempts < retryDelays.length) {
        observed.set(token, { kind: "retry", until: Date.now() + retryDelays[attempts], attempts: attempts + 1 });
        return;
      }
    }
    observed.set(token, { kind: result.kind === "ok" ? "candidate" : "unavailable", until: Date.now() + lifetime });
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      active = tick().catch(() => { reset(); report({ code: "UNEXPECTED" }); }).finally(schedule);
    }, 2_000);
    timer.unref();
  }
  schedule();
  return {
    candidates, prioritize,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
