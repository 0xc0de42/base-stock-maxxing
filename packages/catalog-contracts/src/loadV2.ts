import { z } from "zod";
import { assetRowSchema, nonnegativeDecimalSchema, type AssetRow, type AssetSource } from "./asset.js";
import { addressSchema, executionContextSchema, hashSchema, optionSchema, timestampSchema, type ExecutionContext } from "./primitives.js";
import { ASSET_PAGE_SIZE, assetLoadErrorSchema, assetLoadHttpResponseSchema, assetLoadQuerySchema,
  assetLoadResponseSchema, assetSourceHealthSchema, validateAssetPageChain, type AssetLoadQuery, type AssetLoadResponse } from "./load.js";
import { decode } from "./decode.js";

export const ASSET_LOOKAHEAD_PAGES = 3;
export const DISCOVER_TICKER_SIZE = 10;
/** Markets named one by one in the Discover totals; the rest are only part of the sum. */
export const DISCOVER_TOP_MARKETS = 7;
export const ASSET_BOOTSTRAP_PAGES = { discover: 3, picker: 1 } as const;
export const ASSET_DESTINATIONS = ["discover", "all", "trending", "clanker", "stocks", "fusion"] as const;
export type AssetDestination = typeof ASSET_DESTINATIONS[number];
type Scope = AssetLoadQuery["scope"];

export function assetDestinationSources(destination: AssetDestination): AssetSource[] {
  switch (destination) {
    case "all": return ["fusion", "clanker", "stocks"];
    case "discover": return ["fusion"];
    case "trending": return ["clanker", "stocks"];
    default: return [destination];
  }
}

export function assetDestinationSort(destination: AssetDestination): AssetLoadQuery["sort"] {
  switch (destination) {
    case "trending": return "provider-trending";
    case "stocks": return "name";
    case "discover": case "all": case "clanker": case "fusion": return "newest";
  }
}

/** These defaults are shared by the initial request and the interactive query cache. */
export function assetDestinationQuery(scope: Scope, destination: AssetDestination): AssetLoadQuery {
  const sources = assetDestinationSources(destination);
  return { scope, view: destination === "discover" ? "discover" : "picker", filters: { search: "", sources },
    sort: assetDestinationSort(destination) };
}

const version = z.literal(2);
const scope = assetLoadQuerySchema.shape.scope;
const query = assetLoadQuerySchema;
const id = z.string().min(1).max(128);
const cursor = z.string().min(1).max(4096);
const addresses = (max: number, min = 0) => z.array(addressSchema).min(min).max(max)
  .refine(values => new Set(values.map(v => v.toLowerCase())).size === values.length, "Duplicate address");
export const assetLoadRequestSchemaV2 = z.discriminatedUnion("kind", [
  z.strictObject({ version, kind: z.literal("bootstrap"), scope }),
  z.strictObject({ version, kind: z.literal("hydrate"), scope, token: id }),
  z.strictObject({ version, kind: z.literal("query"), query }),
  z.strictObject({ version, kind: z.literal("continue"), query, snapshotId: id, cursor, count: z.number().int().min(1).max(ASSET_LOOKAHEAD_PAGES) }),
  z.strictObject({ version, kind: z.literal("refresh"), query, anchors: addresses(ASSET_PAGE_SIZE), includeTicker: z.literal(true).optional() }),
  z.strictObject({ version, kind: z.literal("totals"), scope }),
  z.strictObject({ version, kind: z.literal("lookup"), scope, addresses: addresses(10, 1) }),
  z.strictObject({ version, kind: z.literal("check"), query, snapshotId: id, dataRevision: id, orderRevision: id, addresses: addresses(ASSET_PAGE_SIZE),
    ticker: z.strictObject({ dataRevision: id, addresses: addresses(DISCOVER_TICKER_SIZE, DISCOVER_TICKER_SIZE) }).optional() }),
]).refine(input => {
  if (input.kind === "refresh" && input.includeTicker) return input.query.view === "discover";
  if (input.kind !== "check" || !input.ticker) return true;
  const visible = new Set(input.addresses.map(a => a.toLowerCase()));
  return input.query.view === "discover" && input.ticker.addresses.every(a => !visible.has(a.toLowerCase()));
}, "Invalid Discover ticker request");
export type AssetLoadRequestV2 = z.infer<typeof assetLoadRequestSchemaV2>;
export const decodeAssetLoadRequestV2 = (input: unknown) => decode(assetLoadRequestSchemaV2, input);

function executionKey(execution: ExecutionContext): string {
  return execution.kind === "source-chain" ? "source-chain" : JSON.stringify([execution.sourceChainId, execution.chainId,
    execution.instanceId, execution.forkBlock.number, execution.forkBlock.hash]);
}
export function assetRowKey(scope: Scope, execution: ExecutionContext, dataRevision: string, address: string): string {
  return JSON.stringify([scope.chainId, scope.deploymentId, executionKey(execution), dataRevision, address.toLowerCase()]);
}

const common = { version, scope, epoch: id, sequence: z.number().int().positive() };
const reference = z.string().min(1).max(4096).startsWith("[");
const dictionary = z.record(reference, assetRowSchema).refine(rows => Object.keys(rows).length <= 450, "Too many rows");
const snapshotSchema = z.strictObject({
  ...assetLoadResponseSchema.shape, version,
  policy: z.strictObject({ pageSize: z.literal(ASSET_PAGE_SIZE), lookaheadPages: z.literal(ASSET_LOOKAHEAD_PAGES),
    bootstrapPages: z.union([z.literal(ASSET_BOOTSTRAP_PAGES.discover), z.literal(ASSET_BOOTSTRAP_PAGES.picker)]) }),
  execution: executionContextSchema, orderRevision: id, previousCursor: optionSchema(cursor),
  pages: z.array(z.strictObject({ index: z.number().int().nonnegative(), cursor, refs: z.array(reference).max(ASSET_PAGE_SIZE) }))
    .min(1).max(ASSET_LOOKAHEAD_PAGES),
});
export type AssetWireSnapshotV2 = z.infer<typeof snapshotSchema>;
export type AssetSnapshotV2 = Omit<AssetWireSnapshotV2, "pages"> & Pick<AssetLoadResponse, "pages">;
const destination = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), snapshot: snapshotSchema }),
  z.strictObject({ status: z.literal("pending") }),
  z.strictObject({ status: z.literal("failed"), error: assetLoadErrorSchema }),
]);
const bootstrap = {
  ...common, dictionary,
  destinations: z.strictObject({ discover: destination, all: destination, trending: destination, clanker: destination,
    stocks: destination, fusion: destination, selected: z.strictObject({ status: z.literal("local") }) }),
  hydration: optionSchema(z.strictObject({ token: id, retryAfterMs: z.number().int().positive().max(35_000), expiresAtMs: timestampSchema })),
};
const page = { ...common, dictionary, snapshot: snapshotSchema };
const observed = { ...common, execution: executionContextSchema, sources: z.array(assetSourceHealthSchema).min(1).max(3) };
/** Sums over every registered portfolio. A portfolio counts only what it holds directly, so shares it owns in
 * another portfolio are never counted twice. `complete` is false when any portfolio could not be counted. */
export const discoverTotalsSchema = z.strictObject({
  currency: z.literal("USDC"),
  backing: optionSchema(z.strictObject({ amount: nonnegativeDecimalSchema, complete: z.boolean(), stale: z.boolean() })),
  volume24h: optionSchema(z.strictObject({ amount: nonnegativeDecimalSchema, complete: z.boolean() })),
  /** Largest direct backing first. `more` counts the remaining valued portfolios. */
  top: z.array(z.strictObject({ address: addressSchema, symbol: z.string().min(1).max(64), backing: nonnegativeDecimalSchema })).max(DISCOVER_TOP_MARKETS),
  more: z.number().int().nonnegative(),
});
export type DiscoverTotals = z.infer<typeof discoverTotalsSchema>;
const wire = z.discriminatedUnion("kind", [
  z.strictObject({ ...bootstrap, kind: z.literal("bootstrap") }),
  z.strictObject({ ...bootstrap, kind: z.literal("hydrate") }),
  z.strictObject({ ...page, kind: z.literal("query") }),
  z.strictObject({ ...page, kind: z.literal("continue") }),
  z.strictObject({ ...page, kind: z.literal("refresh"), tickerRefs: z.array(reference).length(DISCOVER_TICKER_SIZE).optional() }),
  z.strictObject({ ...observed, kind: z.literal("totals"), totals: discoverTotalsSchema }),
  z.strictObject({ ...observed, kind: z.literal("lookup"), rows: z.array(assetRowSchema).max(10),
    launchHints: z.array(z.strictObject({ token: addressSchema, factory: addressSchema, txHash: hashSchema })).max(10).optional() }),
  z.strictObject({ ...observed, kind: z.literal("check"), query, snapshotId: id, dataRevision: id, orderRevision: id,
    status: z.enum(["unchanged", "metrics", "replacement"]), rows: z.array(assetRowSchema).max(ASSET_PAGE_SIZE + DISCOVER_TICKER_SIZE) }),
]);
export type AssetLoadWireResponseV2 = z.infer<typeof wire>;
type Bootstrap = Extract<AssetLoadWireResponseV2, { kind: "bootstrap" | "hydrate" }>;
type Destination = Bootstrap["destinations"][AssetDestination];
type Resolved = Exclude<Destination, { status: "ready" }> | { status: "ready"; snapshot: AssetSnapshotV2 };

const sameScope = (a: Scope, b: Scope) => a.deploymentId === b.deploymentId && a.chainId === b.chainId;
function inScope(row: AssetRow, scope: Scope, execution: ExecutionContext): boolean {
  return row.identity.chainId === scope.chainId && row.capabilities.deploymentId === scope.deploymentId
    && executionKey(row.execution) === executionKey(execution);
}
function inflate(snapshot: AssetWireSnapshotV2, dictionary: Record<string, AssetRow>): AssetSnapshotV2 {
  return { ...snapshot, pages: snapshot.pages.map(({ index, cursor, refs }) => ({ index, cursor, rows: refs.map(ref => dictionary[ref]) })) };
}

/** Check the wire dictionary and all page chains before exposing a single hydrated row. */
export const assetLoadWireResponseSchemaV2 = wire.superRefine((body, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const scope = body.scope;
  const checkExecution = (execution: ExecutionContext) => {
    if (execution.kind === "fork" && execution.sourceChainId !== scope.chainId) issue("Wrong fork source");
  };
  if (body.kind === "totals") {
    checkExecution(body.execution);
    const { top, more, backing } = body.totals;
    if (new Set(top.map(market => market.address.toLowerCase())).size !== top.length) issue("Duplicate market");
    if (more && top.length < DISCOVER_TOP_MARKETS) issue("Missing top market");
    if (backing.kind === "none" && (top.length || more)) issue("Unexpected market backing");
    return;
  }
  if (body.kind === "check" || body.kind === "lookup") {
    checkExecution(body.execution);
    if (body.rows.some(row => !inScope(row, scope, body.execution))) issue("Observation scope mismatch");
    if (new Set(body.rows.map(row => row.identity.address.toLowerCase())).size !== body.rows.length) issue("Duplicate row");
    if (new Set(body.sources.map(s => s.source)).size !== body.sources.length) issue("Duplicate source");
    if (body.kind === "check") {
      if (!sameScope(body.query.scope, scope)) issue("Query scope mismatch");
      if (body.query.view !== "discover" && body.rows.length > ASSET_PAGE_SIZE) issue("Too many updates");
      if (body.status === "unchanged" && body.rows.length) issue("Unexpected metric updates");
      if (body.sources.length !== body.query.filters.sources.length || body.sources.some(s => !body.query.filters.sources.includes(s.source))) issue("Missing query source");
      if (body.rows.some(row => !row.provenance.some(s => body.query.filters.sources.includes(s)) ||
          (body.query.view === "discover" && row.classification !== "fusion-portfolio"))) issue("Unexpected metric identity");
    }
    return;
  }
  const used = new Set<string>();
  let firstExecution: string | undefined;
  const checkSnapshot = (snapshot: AssetWireSnapshotV2, name?: AssetDestination) => {
    const content = inflate(snapshot, body.dictionary);
    const { previousCursor, execution } = content;
    if (content.policy.bootstrapPages !== ASSET_BOOTSTRAP_PAGES[content.query.view]) issue("Wrong bootstrap policy");
    checkExecution(execution);
    firstExecution ??= executionKey(execution);
    if (firstExecution !== executionKey(execution)) issue("Mixed execution contexts");
    if (!sameScope(snapshot.query.scope, scope)) issue("Snapshot scope mismatch");
    if (name) {
      const expected = assetDestinationQuery(scope, name);
      const actual = snapshot.query;
      if (actual.view !== expected.view || actual.sort !== expected.sort || actual.filters.search !== "" ||
          actual.filters.sources.join(",") !== expected.filters.sources.join(",")) issue("Wrong destination query");
      if (content.pages.length > ASSET_BOOTSTRAP_PAGES[expected.view]) issue("Unexpected bootstrap page count");
    }
    const start = content.pages[0]?.index;
    if ((name || body.kind === "query") && start !== 0) issue("Initial page must start at zero");
    if ((start === 0) !== (previousCursor.kind === "none")) issue("Inconsistent previous cursor");
    const last = content.pages[content.pages.length - 1];
    if (last && last.index > 0 && !last.rows.length) issue("Empty continuation");
    if (content.sources.every(source => source.status === "unavailable")) issue("Empty coverage");
    if (content.total.kind === "some") {
      if (content.sources.some(source => source.status === "unavailable" || source.enumeration !== "complete")) issue("Unknown total");
      if (last) {
        const end = last.index * ASSET_PAGE_SIZE + last.rows.length;
        if (content.exhausted ? end !== content.total.value : end >= content.total.value) issue("Invalid reported total");
      }
    }
    const cursors = [...content.pages.map(p => p.cursor),
      ...(previousCursor.kind === "some" ? [previousCursor.value] : []), ...(content.nextCursor.kind === "some" ? [content.nextCursor.value] : [])];
    if (new Set(cursors).size !== cursors.length) issue("Cursor cycle");
    for (const page of snapshot.pages) for (const ref of page.refs) {
      const row = body.dictionary[ref];
      if (!row || !inScope(row, scope, execution) || ref !== assetRowKey(scope, execution, content.dataRevision, row.identity.address)) {
        issue("Missing or mismatched row reference");
        return;
      }
      used.add(ref);
    }
    if (body.kind === "refresh" && body.tickerRefs) {
      if (!start || content.query.view !== "discover") issue("Unexpected ticker");
      for (const ref of body.tickerRefs) {
        const row = body.dictionary[ref];
        if (used.has(ref) || !row || !inScope(row, scope, execution) || row.classification !== "fusion-portfolio" ||
            !row.provenance.some(s => content.query.filters.sources.includes(s)) ||
            ref !== assetRowKey(scope, execution, content.dataRevision, row.identity.address)) issue("Invalid ticker reference");
        used.add(ref);
      }
    }
    validateAssetPageChain(content, issue);
  };
  if ("destinations" in body) {
    let pending = false;
    for (const name of ASSET_DESTINATIONS) {
      const entry = body.destinations[name];
      if (entry.status === "ready") checkSnapshot(entry.snapshot, name);
      if (entry.status === "pending") pending = true;
    }
    if (pending !== (body.hydration.kind === "some")) issue("Inconsistent hydration status");
  } else checkSnapshot(body.snapshot);
  if (used.size !== Object.keys(body.dictionary).length) issue("Unreferenced row");
});

function resolveResponse(body: AssetLoadWireResponseV2) {
  if (!("dictionary" in body)) return body;
  if (body.kind === "refresh") {
    const { dictionary, snapshot, tickerRefs, ...rest } = body;
    return { ...rest, snapshot: inflate(snapshot, dictionary), ticker: tickerRefs?.map(ref => dictionary[ref]) };
  }
  if ("snapshot" in body) {
    const { dictionary, snapshot, ...rest } = body;
    return { ...rest, snapshot: inflate(snapshot, dictionary) };
  }
  const { dictionary, destinations, ...rest } = body;
  const get = (name: AssetDestination): Resolved => {
    const entry = destinations[name];
    return entry.status === "ready" ? { status: "ready", snapshot: inflate(entry.snapshot, dictionary) } : entry;
  };
  return { ...rest, destinations: { discover: get("discover"), all: get("all"), trending: get("trending"),
    clanker: get("clanker"), stocks: get("stocks"), fusion: get("fusion"), selected: destinations.selected } };
}
const [, badRequest, stale, unavailable] = assetLoadHttpResponseSchema.options;
export const assetLoadWireHttpResponseSchemaV2 = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(200), body: assetLoadWireResponseSchemaV2 }), badRequest, stale, unavailable,
]);
export const assetLoadResponseSchemaV2 = assetLoadWireResponseSchemaV2.transform(resolveResponse);
export const assetLoadHttpResponseSchemaV2 = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(200), body: assetLoadResponseSchemaV2 }), badRequest, stale, unavailable,
]);
export type AssetLoadWireHttpResponseV2 = z.infer<typeof assetLoadWireHttpResponseSchemaV2>;
export type AssetLoadResponseV2 = z.infer<typeof assetLoadResponseSchemaV2>;
export type AssetLoadHttpResponseV2 = z.infer<typeof assetLoadHttpResponseSchemaV2>;
export const decodeAssetLoadResponseV2 = (input: unknown) => decode(assetLoadResponseSchemaV2, input);
export const decodeAssetLoadHttpResponseV2 = (input: unknown) => decode(assetLoadHttpResponseSchemaV2, input);
export const decodeAssetLoadWireHttpResponseV2 = (input: unknown) => decode(assetLoadWireHttpResponseSchemaV2, input);
