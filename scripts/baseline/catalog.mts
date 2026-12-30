import {
  assetDestinationQuery,
  decodeAssetLoadHttpResponse,
  err,
  none,
  ok,
  some,
  type AssetLoadResponse,
  type AssetRow,
} from "@fusion/catalog-contracts";
import { createAssetCollection } from "../../backend/src/assets/collection.ts";
import { createAssetLoadHandler } from "../../backend/src/assets/http.ts";
import { createAssetLoadService } from "../../backend/src/assets/load.ts";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.ts";
import { stockPoolsSchema } from "../../backend/src/catalog/cstockPools.ts";
import markets from "../../backend/src/catalog/cstockPools.json" with { type: "json" };
import { readCStocks } from "../../backend/src/catalog/cstocks.ts";
import { healthResponse } from "../../backend/src/http/routes/status.ts";
import { silentLogger as logger } from "../../tests/helpers/log.mts";
import { catalogSchema, warmRequests, type Capture, type Report } from "./evidence.mts";

type Evidence = Report["evidence"];
type Catalog = Pick<Evidence, "health" | "errors" | "stocks"> & { stockLoad: Report["metrics"]["stockLoad"] };
const failed = err({ code: "SOURCE_UNAVAILABLE" as const });

async function body(response: Response) {
  const value: unknown = await response.json();
  return { status: response.status, body: value };
}

function summarize(row: AssetRow) {
  return {
    address: row.identity.address.toLowerCase(),
    symbol: row.metadata.symbol,
    purchase: row.capabilities.status === "unavailable" ? row.capabilities.reason : row.capabilities.status,
  };
}

export async function captureCatalog(scope: Evidence["scope"]): Promise<Capture<Catalog>> {
  const listed = readCStocks();
  const pools = stockPoolsSchema.safeParse(markets);
  if (listed.kind === "error" || !pools.success) return failed;
  const deployment = { chainId: 8453, deploymentId: scope.factories[0].address } as const;
  const execution = {
    kind: "fork",
    chainId: scope.chainId,
    sourceChainId: scope.upstreamChainId,
    instanceId: "offline",
    forkBlock: { hash: scope.pin.hash, number: String(scope.pin.number) },
  } as const;
  const now = () => scope.head.timestamp * 1000;
  // Fixture policy only. An actual executor's current assetKind cannot be inferred from a pool file.
  const routes = new Set(pools.data.pools.map((row) => row.address.toLowerCase()));
  const read = createAssetCollection(
    [
      {
        ...deployment,
        execution,
        stockRoutes: async () => some(routes),
        fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: now() }),
      },
    ],
    async (source) => (source === "stocks" ? listed : ok({ rows: [], next: none(), fetchedAtMs: now() })),
    { logger, now },
  );
  const handle = createAssetLoadHandler({
    mode: "load",
    v1: createAssetLoadService(read, now),
    v2: createAssetLoadServiceV2(read, { logger, now }),
  });
  const send = async (payload: unknown) =>
    body(
      await handle(
        new Request("http://fixture.invalid/api/v1/load", {
          method: "POST",
          body: JSON.stringify(payload),
        }),
      ),
    );
  const query = assetDestinationQuery(deployment, "stocks");
  async function load(search = ""): Promise<Capture<{ snapshot: AssetLoadResponse; ms: number }>> {
    const start = performance.now();
    const reply = await send({ kind: "initial", query: { ...query, filters: { ...query.filters, search } } });
    const ms = performance.now() - start;
    const response = decodeAssetLoadHttpResponse(reply);
    if (response.kind === "error" || response.value.status !== 200 || !response.value.body.exhausted) return failed;
    return ok({ snapshot: response.value.body, ms });
  }
  const first = await load();
  if (first.kind === "error") return first;
  const warmMs: number[] = [];
  for (let i = 0; i < warmRequests; i++) {
    const warm = await load();
    if (warm.kind === "error") return warm;
    warmMs.push(warm.value.ms);
  }
  const { pages, total } = first.value.snapshot;
  const rows = pages.flatMap((page) => page.rows).map(summarize);
  const unverified = rows.find((row) => row.purchase === "unverified");
  const unavailable = rows.find((row) => row.purchase === "route-unavailable");
  if (!unverified || !unavailable || total.kind === "none") return failed;
  for (const match of [unverified, unavailable]) {
    const found = await load(match.address);
    if (found.kind === "error") return found;
    const hits = found.value.snapshot.pages.flatMap((page) => page.rows);
    if (
      hits.length !== 1 ||
      hits[0].identity.address.toLowerCase() !== match.address ||
      summarize(hits[0]).purchase !== match.purchase
    )
      return failed;
  }

  const health = await healthResponse(async () => ok(true), undefined);
  const offline = await healthResponse(async () => ok(false), undefined);
  if (health.kind === "error" || offline.kind === "error") return failed;
  const catalog = catalogSchema.safeParse({
    stocks: {
      rows,
      total: total.value,
      pages: pages.map((page) => page.rows.length),
      search: { unverified: unverified.address, unavailable: unavailable.address },
    },
    health: await body(health.value),
    errors: {
      offline: await body(offline.value),
      invalid: await send({}),
      stale: await send({ kind: "continue", snapshotId: "expired", cursor: "expired" }),
    },
  });
  return catalog.success
    ? ok({ ...catalog.data, stockLoad: { coldMs: first.value.ms, warmMs } })
    : err({ code: "INVALID_EVIDENCE" });
}
