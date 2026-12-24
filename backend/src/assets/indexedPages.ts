import { createHash } from "node:crypto";
import {
  err,
  none,
  ok,
  some,
  type AssetLoadError,
  type AssetRow,
  type AssetSourceHealth,
  type ExecutionContext,
  type Result,
} from "@fusion/catalog-contracts";
import type { ClankerLaunch, ClankerReader, IndexError, IndexStatus, LaunchFilter } from "../catalog/indexer/contract";
import type { RouteCandidates } from "../catalog/trading-routes/sweep";
import type { AssetCollection } from "./collection";
import type { AssetView } from "./load";
import { missing } from "./normalize";

type Read<T> = Result<T, AssetLoadError>;
/** Execution hints influence default discovery only. They never confer eligibility. */
export interface AssetLaunchIndex extends ClankerReader {
  eligibleRoutes?(deploymentId: string, hints?: readonly string[]): Promise<RouteCandidates>;
  preferredAddresses?(deploymentId: string): readonly string[];
  prioritizeRoutes?(addresses: readonly string[], deploymentId: string): void;
}
interface Slot {
  position: number;
  row: AssetRow;
}
export interface IndexedPages {
  length: number;
  orderRevision: string;
  range(start: number, end: number): Read<AssetRow[]>;
  select(addresses: string[]): Read<AssetRow[]>;
  anchor(addresses: string[]): Read<number>;
}

/** A listed stock that this deployment's executor can't trade. */
export const blockedStock = (row: AssetRow) =>
  row.classification === "stock-token" && row.capabilities.status === "unavailable";
const key = (row: AssetRow) => row.identity.address.toLowerCase();
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function indexUnavailable(sources: AssetSourceHealth[]): AssetLoadError {
  return {
    code: "ASSETS_UNAVAILABLE",
    sources: sources.map((health) =>
      health.source === "clanker"
        ? { ...health, status: "unavailable", enumeration: "unknown", reason: some("upstream-failure") }
        : health,
    ),
  };
}
function indexError(error: IndexError, sources: AssetSourceHealth[]): AssetLoadError {
  if (error.code === "STALE_REVISION") return { code: "STALE_CURSOR" };
  if (error.code === "INVALID_QUERY") return { code: "INVALID_QUERY" };
  return indexUnavailable(sources);
}

function coverage(sources: AssetSourceHealth[], status: IndexStatus): AssetSourceHealth[] {
  return sources.map((source) => {
    if (source.source !== "clanker") return source;
    const failed = status.failedRanges > 0 || source.status !== "healthy";
    return {
      ...source,
      enumeration: status.complete ? "complete" : "partial",
      status: failed ? "stale" : "healthy",
      refresh: status.complete ? "idle" : "refreshing",
      reason: status.failedRanges > 0 ? some("upstream-failure") : source.reason,
    };
  });
}

function withBadge(row: AssetRow): AssetRow {
  return row.provenance.includes("clanker") ? row : { ...row, provenance: [...row.provenance, "clanker"] };
}

/** The source launch can rule out fork compatibility, never prove executable code or liquidity. */
export function compatibleLaunch(launch: ClankerLaunch, execution: ExecutionContext): boolean {
  if (execution.kind !== "fork") return true;
  const fork = BigInt(execution.forkBlock.number);
  return (
    BigInt(launch.blockNumber) < fork ||
    (BigInt(launch.blockNumber) === fork && launch.blockHash.toLowerCase() === execution.forkBlock.hash.toLowerCase())
  );
}

export function identity(
  launch: ClankerLaunch,
  execution: ExecutionContext,
  deploymentId: string,
  observation?: AssetRow,
): AssetRow {
  if (observation && observation.classification !== "token") return withBadge(observation);
  const { token, name, symbol } = launch;
  const metadata = {
    name: name.kind === "some" ? name.value : (observation?.metadata.name ?? token),
    symbol: symbol.kind === "some" ? symbol.value : (observation?.metadata.symbol ?? token),
  };
  const capabilities: AssetRow["capabilities"] = compatibleLaunch(launch, execution)
    ? (observation?.capabilities ?? { status: "unverified", deploymentId })
    : { status: "unavailable", deploymentId, reason: "unsupported-deployment" };
  const pairType = launch.pairType.kind === "some" ? { pairType: launch.pairType.value } : {};
  if (observation)
    return { ...withBadge(observation), ...pairType, capabilities, metadata: { ...observation.metadata, ...metadata } };
  const absent = missing("not-reported");
  return {
    execution,
    identity: { chainId: launch.chainId, address: token },
    classification: "token",
    provenance: ["clanker"],
    ...pairType,
    metadata: { ...metadata, createdAtMs: none(), creator: none(), image: none() },
    valuation: { primary: absent, alternatives: [] },
    volume24h: absent,
    supplyValue: absent,
    holders: absent,
    returns: { "1h": absent, "4h": absent, "12h": absent, "24h": absent },
    capabilities,
    extension: { kind: "none" },
  };
}

export function indexedLookup(
  reader: ClankerReader,
  collection: AssetCollection,
  deploymentId: string,
  addresses: string[],
): Read<AssetCollection> {
  const status = reader.status();
  if (status.kind === "error") return err(indexError(status.error, collection.sources));
  const launches = reader.lookup(status.value.revision, addresses);
  if (launches.kind === "error") return err(indexError(launches.error, collection.sources));
  const rows = new Map(collection.rows.map((row) => [key(row), row]));
  const hints = new Map(collection.launchHints?.map((hint) => [hint.token.toLowerCase(), hint]));
  for (const launch of launches.value) {
    rows.set(launch.token, identity(launch, collection.execution, deploymentId, rows.get(launch.token)));
    hints.set(launch.token, { token: launch.token, factory: launch.factory, txHash: launch.transactionHash });
  }
  return ok({
    ...collection,
    sources: coverage(collection.sources, status.value),
    rows: [...rows.values()],
    launchHints: [...hints.values()],
  });
}

function matches(row: AssetRow, needle: string): boolean {
  return [
    key(row),
    row.metadata.name,
    row.metadata.symbol,
    ...(row.classification === "stock-token" ? ["cstocks"] : []),
  ].some((text) => text.toLowerCase().includes(needle));
}

/** Only remember the slots owned by the other sources. All intervening ranks
 * belong to the pinned launch query, regardless of the number of launches. */
function interleaved(rows: AssetRow[], indexed: number, preferred: AssetRow[]): Slot[] {
  const fusion = rows.filter((row) => row.provenance.includes("fusion"));
  const listed = rows.filter((row) => !row.provenance.includes("fusion") && row.provenance.includes("stocks"));
  const stocks = listed.filter((row) => !blockedStock(row)),
    blocked = listed.filter(blockedStock);
  const extra = rows.filter((row) => !row.provenance.includes("fusion") && !row.provenance.includes("stocks"));
  const clanker = preferred.length + indexed + extra.length;
  const round = (i: number) => Math.min(i, fusion.length) + Math.min(i, clanker) + Math.min(i, stocks.length);
  return [
    ...fusion.map((row, i) => ({ row, position: round(i) })),
    ...preferred.map((row, i) => ({ row, position: round(i) + Number(i < fusion.length) })),
    ...extra.map((row, i) => {
      const rank = preferred.length + indexed + i;
      return { row, position: round(rank) + Number(rank < fusion.length) };
    }),
    ...stocks.map((row, i) => ({ row, position: round(i) + Number(i < fusion.length) + Number(i < clanker) })),
    ...blocked.map((row, i) => ({ row, position: fusion.length + clanker + stocks.length + i })),
  ].sort((a, b) => a.position - b.position);
}

interface Placement {
  view: AssetView;
  filter: LaunchFilter;
  /** Rows owned by the other sources, which are placed between the indexed launches. */
  rows: AssetRow[];
  /** How many launches the filter matches. */
  indexed: number;
  positions: AssetCollection["registrationPositions"];
  preferred: AssetRow[];
}

function localSlots(
  reader: ClankerReader,
  { view, filter, rows, indexed, positions, preferred }: Placement,
): Read<Slot[]> {
  if (view.query.sort === "interleaved-discovery") return ok(interleaved(rows, indexed, preferred));
  const slots: Slot[] = [];
  for (const row of rows) {
    const token = key(row),
      position = positions?.get(token);
    const rank = blockedStock(row)
      ? ok(indexed)
      : view.query.sort === "name"
        ? reader.beforeName(filter, row.metadata.name, token)
        : position
          ? reader.beforePosition(filter, { ...position, token })
          : ok(indexed);
    if (rank.kind === "error") return err(indexError(rank.error, view.sources));
    slots.push({ row, position: rank.value });
  }
  slots.sort((a, b) => a.position - b.position);
  slots.forEach((slot, i) => {
    slot.position += i;
  });
  return ok(slots);
}

export function indexedView(reader: AssetLaunchIndex, view: AssetView, collection: AssetCollection): Read<AssetView> {
  const { execution, query } = view;
  const state = reader.status();
  if (state.kind === "error") return err(indexError(state.error, view.sources));
  const { revision, total } = state.value;
  const sources = coverage(view.sources, state.value);
  const search = query.filters.search.trim().toLowerCase();
  const observed = new Map(structuredClone(view.rows).map((row) => [key(row), row]));
  const priority =
    !search && query.sort === "interleaved-discovery"
      ? new Set(reader.preferredAddresses?.(query.scope.deploymentId).map((token) => token.toLowerCase()))
      : new Set<string>();
  const overlaps = reader.lookup(revision, [...observed.keys(), ...priority]);
  if (overlaps.kind === "error") return err(indexError(overlaps.error, sources));
  const launches = new Map(overlaps.value.map((launch) => [launch.token, launch]));
  const ranked = new Set(collection.clankerRanking?.map((address) => address.toLowerCase()));
  const approved = new Set(collection.approvedClankerAddresses?.map((address) => address.toLowerCase()));
  const local: AssetRow[] = [],
    exclude: string[] = [];
  for (const [address, row] of observed) {
    const launch = launches.get(address);
    const owned = row.provenance.some((source) => source !== "clanker" && query.filters.sources.includes(source));
    if (launch && !owned) continue;
    // Ranking provides observations. Only independently approved tokens can
    // supplement the inventory before their historical logs are indexed.
    if (!owned && ranked.has(address) && !approved.has(address)) continue;
    if (launch) exclude.push(address);
    if (matches(row, search) || (launch && matches(identity(launch, execution, query.scope.deploymentId), search)))
      local.push(launch ? withBadge(row) : row);
  }
  const render = (launch: ClankerLaunch) =>
    identity(launch, execution, query.scope.deploymentId, observed.get(launch.token));
  const preferred: AssetRow[] = [];
  for (const token of priority) {
    const launch = launches.get(token);
    if (!launch || !compatibleLaunch(launch, execution) || exclude.includes(token)) continue;
    exclude.push(token);
    preferred.push(render(launch));
  }
  const filter = {
    revision,
    search,
    exclude,
    preferThroughBlock:
      query.sort === "interleaved-discovery" && execution.kind === "fork"
        ? Number(execution.forkBlock.number)
        : undefined,
    sort: query.sort === "name" ? ("name" as const) : ("newest" as const),
  };
  const count = search ? reader.count(filter) : ok(total - exclude.length);
  if (count.kind === "error") return err(indexError(count.error, sources));
  const placed = localSlots(reader, {
    view,
    filter,
    rows: local,
    indexed: count.value,
    positions: collection.registrationPositions,
    preferred,
  });
  if (placed.kind === "error") return placed;
  const slots = placed.value;
  const byAddress = new Map(slots.map((slot) => [key(slot.row), slot]));
  const orderRevision = digest([revision, query.sort, slots.map((slot) => [slot.position, key(slot.row)])]);
  const indexed: IndexedPages = {
    length: count.value + slots.length,
    orderRevision,
    range(start, end) {
      const before = slots.filter((slot) => slot.position < start).length;
      const within = slots.filter((slot) => slot.position >= start && slot.position < end);
      const limit = end - start - within.length;
      // Even a local-only page must reject a revision invalidated by a reorg.
      const result = limit ? reader.search({ ...filter, offset: start - before, limit }) : reader.lookup(revision, []);
      if (result.kind === "error") return err(indexError(result.error, sources));
      if (result.value.length !== limit) return err(indexUnavailable(sources));
      reader.prioritizeRoutes?.(
        result.value.filter((launch) => compatibleLaunch(launch, execution)).map((launch) => launch.token),
        query.scope.deploymentId,
      );
      const rows = result.value.map(render);
      for (const slot of within) rows.splice(slot.position - start, 0, slot.row);
      return ok(rows);
    },
    select(addresses) {
      const result = reader.lookup(revision, addresses);
      if (result.kind === "error") return err(indexError(result.error, sources));
      const selected = new Map(
        result.value
          .filter(
            (launch) =>
              !exclude.includes(launch.token) && matches(identity(launch, execution, query.scope.deploymentId), search),
          )
          .map((launch) => [launch.token, render(launch)]),
      );
      return ok(
        addresses.flatMap(
          (address) => byAddress.get(address.toLowerCase())?.row ?? selected.get(address.toLowerCase()) ?? [],
        ),
      );
    },
    anchor(addresses) {
      for (const address of addresses) {
        const slot = byAddress.get(address.toLowerCase());
        if (slot) return ok(slot.position);
        const rank = reader.position(filter, address);
        if (rank.kind === "error") return err(indexError(rank.error, sources));
        if (rank.value.kind === "none") continue;
        let position = rank.value.value;
        for (const local of slots) {
          if (local.position > position) break;
          position++;
        }
        return ok(position);
      }
      return ok(0);
    },
  };
  const dataRevision = digest([
    view.dataRevision,
    query.filters.sources,
    revision,
    state.value.complete,
    state.value.failedRanges,
  ]);
  return ok({ ...view, rows: local, indexed, sources, dataRevision });
}
