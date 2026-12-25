import type { StageMaintenance } from "../maintenance";
import { addressSchema, none, ok, some, type Option, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../../packages/fusion-read/src/types";
import type { ClankerLaunch, ClankerReader, IndexError } from "../indexer/contract";
import { approvedRoutes, type ApprovedRoutes } from "./approvedRoutes";
import { BASE_CHAIN_ID } from "../../config/constants";

export interface RouteCandidates {
  block: Option<Pick<BlockRef, "number" | "hash">>;
  addresses: readonly string[];
}

type Failure = Exclude<RouteStatus, { status: "ready" }>;
export interface RouteReads {
  forkBlock: number;
  busy(): boolean;
  registered(tokens: readonly string[], block: BlockRef): Promise<Result<ReadonlySet<string>, Failure>>;
  head(): Promise<Result<BlockRef, Failure>>;
  onChain(block: Pick<BlockRef, "number" | "hash">): Promise<Result<boolean, Failure>>;
  probe(launch: ClankerLaunch, block: BlockRef): Promise<Result<unknown, Failure>>;
}

const batchSize = 32;
const maxHints = 150;
const foregroundBudget = 3_000;
const lifetime = 120_000;
const retryDelays = [10_000, 30_000];
type Observation = { until: number } & ({ kind: "candidate" | "unavailable" } | { kind: "retry"; attempts: number });

const noApprovals = approvedRoutes([], [], { save: () => ok(undefined), remove: () => ok(undefined) }, () => undefined);

interface RouteSweep {
  reads: RouteReads;
  onError: (error: IndexError) => void;
  maintenance?: StageMaintenance;
  /** Left out, no launch is approved. */
  approved?: ApprovedRoutes;
}

/** A single read-only worker. Hints only influence priority. Every probe needs
 * a canonical indexed launch and runs under the same fixed demo policy. Approved
 * launches are checked first and keep a pass until a newer check fails. */
export function startRouteSweep(
  reader: ClankerReader,
  { reads, onError: report, maintenance, approved = noApprovals }: RouteSweep,
) {
  const exact = new Set<string>();
  const visible = new Set<string>();
  const observed = new Map<string, Observation>();
  let head: BlockRef | undefined;
  let revision = 0;
  let checkedAt = 0;
  let offset = 0;
  let approvedTurn = false;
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
  /** Launches that passed at this head within the lifetime, latest first. */
  function fresh(now: number): string[] {
    return [...observed]
      .filter(([, value]) => value.kind === "candidate" && value.until > now)
      .reverse()
      .map(([token]) => token);
  }
  function candidates(): RouteCandidates {
    if (stopped || !head || !canonical()) return { block: none(), addresses: [] };
    const now = Date.now();
    if (checkedAt + lifetime <= now) return { block: none(), addresses: [] };
    const passing = approved.passing();
    const launches = reader.lookup(revision, passing);
    if (launches.kind === "error") {
      report(launches.error);
      return { block: none(), addresses: [] };
    }
    const indexed = new Set(launches.value.map((launch) => launch.token));
    return {
      block: some({ number: head.number, hash: head.hash }),
      addresses: [...new Set([...fresh(now), ...passing.filter((token) => indexed.has(token))])],
    };
  }
  function prioritize(addresses: readonly string[], priority: "exact" | "visible" = "visible") {
    if (stopped) return;
    const hints = priority === "exact" ? exact : visible;
    for (const token of hints) if (observed.has(token)) hints.delete(token);
    for (const address of addresses.slice(0, maxHints)) {
      if (hints.size >= maxHints) break;
      const token = address.toLowerCase();
      if ((observed.get(token)?.until ?? 0) <= Date.now() && addressSchema.safeParse(address).success) hints.add(token);
    }
  }

  function next(now: number): ClankerLaunch | undefined {
    for (const [token, value] of observed) {
      if (value.kind !== "retry" && value.until <= now) observed.delete(token);
    }
    const due = (token: string) => (observed.get(token)?.until ?? 0) <= now;
    const retries = [...observed]
      .filter(([, entry]) => entry.kind === "retry" && entry.until <= now)
      .map(([token]) => token);
    // Every new block requeues earlier passes as exact hints and outdates approved ones. Taking
    // turns keeps either group from holding up the other.
    approvedTurn = !approvedTurn;
    const unchecked = approved.unchecked();
    const order =
      approvedTurn && head
        ? [...unchecked, ...approved.outdated(head), ...exact, ...retries, ...visible]
        : [...exact, ...unchecked, ...retries, ...visible];
    const hints = [...new Set(order)].filter(due);
    if (hints.length || !page.length) {
      const status = reader.status();
      if (status.kind === "error") {
        report(status.error);
        return;
      }
      revision = status.value.revision;
    }
    if (hints.length) {
      const result = reader.lookup(revision, hints);
      if (result.kind === "error") {
        report(result.error);
        return;
      }
      const indexed = new Map(result.value.map((launch) => [launch.token, launch]));
      for (const token of hints) {
        exact.delete(token);
        visible.delete(token);
        const launch = indexed.get(token);
        if (launch && launch.chainId === BASE_CHAIN_ID && launch.blockNumber <= reads.forkBlock) return launch;
      }
    }
    if (!page.length) {
      const result = reader.search({ revision, search: "", offset, limit: batchSize, throughBlock: reads.forkBlock });
      if (result.kind === "error") {
        report(result.error);
        return;
      }
      page = result.value;
      offset = page.length < batchSize ? 0 : offset + batchSize;
    }
    while (page.length) {
      const launch = page.shift();
      if (launch && launch.chainId === BASE_CHAIN_ID && launch.blockNumber <= reads.forkBlock && due(launch.token))
        return launch;
    }
  }

  // A canonical head hash fixes all pool state. Retain successful checks for
  // that hash only. Preserve history scan progress and requeue former matches
  // when a local trade advances the chain.
  async function refreshHead(): Promise<BlockRef | undefined> {
    const block = await reads.head();
    if (stopped) return;
    if (block.kind === "error") {
      reset();
      report({ code: block.error.reason === "WRONG_DEPLOYMENT" ? "WRONG_CHAIN" : "RPC_FAILURE" });
      return;
    }
    if (head && canonical() && (block.value.hash !== head.hash || block.value.number !== head.number)) {
      const previous =
        checkedAt + lifetime > Date.now()
          ? fresh(Date.now())
              .filter((token) => !approved.has(token))
              .reverse()
          : [];
      observed.clear();
      prioritize(previous, "exact");
    }
    if (!head) {
      const status = reader.status();
      if (status.kind === "error") {
        report(status.error);
        return;
      }
      revision = status.value.revision;
    }
    checkedAt = Date.now();
    head = block.value;
    return head;
  }

  async function inspect(launch: ClankerLaunch, block: BlockRef) {
    const pinned = revision;
    const result = await reads.probe(launch, block);
    if (stopped) return;
    if (reader.lookup(pinned, []).kind === "error") {
      canonical();
      return;
    }
    const token = launch.token;
    // A check of an approved launch still counts when a new block arrived meanwhile.
    approved.record(token, block, result, head);
    if (head?.hash !== block.hash) return;
    const prior = observed.get(token);
    const attempts = prior?.kind === "retry" ? prior.attempts : 0;
    observed.delete(token);

    if (result.kind === "error" && result.error.status === "retry") {
      if (result.error.reason === "BLOCK_REPLACED") {
        reset();
        return;
      }
      if (attempts < retryDelays.length) {
        observed.set(token, { kind: "retry", until: Date.now() + retryDelays[attempts], attempts: attempts + 1 });
        return;
      }
    }
    observed.set(token, { kind: result.kind === "ok" ? "candidate" : "unavailable", until: Date.now() + lifetime });
  }

  async function tick() {
    if (reads.busy()) return;
    const block = await refreshHead();
    if (!block || reads.busy()) return;
    const launch = next(Date.now());
    if (launch) await inspect(launch, block);
  }

  // Bound foreground work. Broad searches continue in the background. A
  // concurrent request for the same token shares the service discovery.
  const foreground = new Map<string, Promise<void>>();
  async function probeMatches(matches: ClankerLaunch[], block: BlockRef, deadline: number) {
    for (const launch of matches) {
      if (Date.now() >= deadline || stopped || reads.busy() || head?.hash !== block.hash) return;
      if (launch.chainId !== BASE_CHAIN_ID || launch.blockNumber > reads.forkBlock) continue;
      const key = block.hash + launch.token;
      const active = foreground.get(key);
      if (active) {
        await active;
        continue;
      }
      if (foreground.size >= 3) return;
      const task = inspect(launch, block).finally(() => foreground.delete(key));
      foreground.set(key, task);
      await task;
    }
  }
  async function current(hints: readonly string[] = []): Promise<RouteCandidates> {
    const empty = { block: none<BlockRef>(), addresses: [] };
    const block = await refreshHead();
    if (!block) return empty;
    const pending = hints
      .map((token) => token.toLowerCase())
      .filter((token) => (observed.get(token)?.until ?? 0) <= Date.now());
    if (pending.length) {
      prioritize(pending);
      const status = reader.status();
      if (status.kind === "error") {
        report(status.error);
        return empty;
      }
      revision = status.value.revision;
      // A common ticker can match dozens of newer lookalikes. Reserve the
      // first foreground checks for previously registered matches. The log
      // is a scheduling hint only, never evidence of current liquidity.
      let priority: string[] = [];
      if (pending.length > 1) {
        const known = await reads.registered(pending, block);
        if (known.kind === "ok") priority = pending.filter((token) => known.value.has(token));
        else report({ code: "RPC_FAILURE" });
        if (head?.hash !== block.hash || stopped) return empty;
      }
      const order = [...new Set([...priority, ...pending])].slice(0, 3);
      const matches = reader.lookup(revision, order);
      if (matches.kind === "error") {
        report(matches.error);
        return empty;
      }
      // SQLite IN queries do not preserve the order of the supplied keys.
      const byToken = new Map(matches.value.map((match) => [match.token, match]));
      const ordered = order.flatMap((token) => byToken.get(token) ?? []);
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          probeMatches(ordered, block, Date.now() + foregroundBudget),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, foregroundBudget);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      if (head?.hash !== block.hash || !(await refreshHead())) return empty;
    }
    return candidates();
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(
      () => {
        active = (maintenance ? maintenance.tryRun(tick).then(() => undefined) : tick())
          .catch((cause: unknown) => {
            reset();
            report({ code: "UNEXPECTED", cause });
          })
          .finally(schedule);
      },
      maintenance ? 12_000 : 2_000,
    );
    timer.unref();
  }
  schedule();
  return {
    candidates,
    prioritize,
    current,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await Promise.allSettled([active, ...foreground.values()]);
    },
  };
}
