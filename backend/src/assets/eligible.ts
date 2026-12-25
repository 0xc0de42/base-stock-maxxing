import { createHash } from "node:crypto";
import { addressSchema, some, type AssetSourceHealth } from "@fusion/catalog-contracts";
import type { AssetCollection } from "./collection";
import { compatibleLaunch, identity, type AssetLaunchIndex } from "./indexedPages";

export interface CheckedCollection extends AssetCollection {
  stillEligible?: () => Promise<boolean>;
}

interface EligibilityRequest {
  /** Absent when indexing is disabled. Clanker is then reported as unavailable. */
  reader: AssetLaunchIndex | undefined;
  deploymentId: string;
  search: string;
  /** Tokens to check first, unless a text search supplies them. */
  addresses?: string[];
}

/** The historical inventory is never itself a basket list. Join the (much
 * smaller) set of successful checks back to verified launches before sorting. */
export async function eligibleCollection(
  collection: AssetCollection,
  { reader, deploymentId, search, addresses }: EligibilityRequest,
): Promise<CheckedCollection> {
  const { execution } = collection;
  const local = collection.rows.filter((row) => !row.provenance.includes("clanker"));
  const unavailable = (): CheckedCollection => ({
    ...collection,
    rows: local,
    launchHints: [],
    sources: collection.sources.map((source) =>
      source.source === "clanker"
        ? { ...source, status: "unavailable", enumeration: "unknown", reason: some("upstream-failure") }
        : source,
    ),
  });
  if (!reader?.eligibleRoutes || execution.kind !== "fork") return unavailable();
  const routes = reader.eligibleRoutes;
  const before = reader.status();
  if (before.kind === "error") return unavailable();
  const exact = addressSchema.safeParse(search.trim());
  let hints = addresses ?? (exact.success ? [exact.data] : []);
  if (!exact.success && search.trim()) {
    const matches = reader.search({
      revision: before.value.revision,
      search,
      offset: 0,
      limit: 150,
      throughBlock: Number(execution.forkBlock.number),
    });
    if (matches.kind === "error") return unavailable();
    hints = matches.value.map((launch) => launch.token);
  }
  reader.prioritizeRoutes?.(
    [...(collection.approvedClankerAddresses ?? []), ...(collection.clankerRanking ?? [])],
    deploymentId,
  );
  const checked = await routes(deploymentId, hints);
  if (checked.block.kind === "none") return unavailable();
  const hash = checked.block.value.hash;
  const status = reader.status();
  if (status.kind === "error") return unavailable();
  const { revision, failedRanges } = status.value;
  const found = reader.lookup(revision, checked.addresses);
  if (found.kind === "error") return unavailable();
  const observations = new Map(collection.rows.map((row) => [row.identity.address.toLowerCase(), row]));
  const rows = new Map(local.map((row) => [row.identity.address.toLowerCase(), row]));
  const positions = new Map(collection.registrationPositions);
  const launchHints: NonNullable<AssetCollection["launchHints"]> = [];
  for (const launch of found.value) {
    if (!compatibleLaunch(launch, execution)) continue;
    rows.set(launch.token, identity(launch, execution, deploymentId, observations.get(launch.token)));
    positions.set(launch.token, launch);
    launchHints.push({ token: launch.token, factory: launch.factory, txHash: launch.transactionHash });
  }
  // Coverage of historical logs does not imply coverage of executable routes.
  const sources = collection.sources.map((source): AssetSourceHealth =>
    source.source === "clanker"
      ? {
          ...source,
          enumeration: "partial",
          refresh: "refreshing",
          status: failedRanges ? "stale" : "healthy",
          reason: failedRanges ? some("upstream-failure") : { kind: "none" },
        }
      : source,
  );
  const dataRevision = createHash("sha256")
    .update(JSON.stringify([collection.dataRevision, hash, revision, launchHints]))
    .digest("hex");
  return {
    ...collection,
    sources,
    dataRevision,
    rows: [...rows.values()],
    launchHints,
    registrationPositions: positions,
    async stillEligible() {
      const current = await routes(deploymentId);
      if (
        current.block.kind === "none" ||
        current.block.value.hash !== hash ||
        reader.lookup(revision, []).kind === "error"
      )
        return false;
      const eligible = new Set(current.addresses);
      return launchHints.every((hint) => eligible.has(hint.token));
    },
  };
}
