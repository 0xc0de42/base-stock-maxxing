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
import { stockDirectory } from "../../tests/helpers/stock-directory.mts";
import { createAssetLoadHandler } from "../../backend/src/assets/http.ts";
import { createAssetLoadService } from "../../backend/src/assets/load.ts";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.ts";
import { statusRead } from "../../backend/src/http/routes/product.ts";
import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.ts";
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

export async function captureCatalog(scope: Evidence["scope"], runtime: PublicRuntime): Promise<Capture<Catalog>> {
  const deployment = { chainId: 8453, deploymentId: scope.factories[0].address } as const;
  const execution = {
    kind: "fork",
    chainId: scope.chainId,
    sourceChainId: scope.upstreamChainId,
    instanceId: "offline",
    forkBlock: { hash: scope.pin.hash, number: String(scope.pin.number) },
  } as const;
  const now = () => scope.head.timestamp * 1000;
  const stocks = stockDirectory(deployment.deploymentId, execution, {
    number: String(scope.head.number),
    hash: scope.head.hash,
  });
  if (stocks.kind === "error") return failed;
  // The frozen legacy workload measures complete issuer enumeration,
  // including unverified rows. Live picker readiness is tested separately.
  const read = async () => ok({
    ...stocks.value,
    sources: stocks.value.sources.map(source => ({
      ...source, status: "healthy" as const, enumeration: "complete" as const, refresh: "idle" as const, reason: none(),
    })),
  });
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

  // Compare the original public status fields only. Index progress belongs to the current runtime.
  const { number, hash } = scope.head;
  const signal = new AbortController().signal;
  const health = await statusRead(
    "/api/v1/health",
    {
      status: async () =>
        ok({
          runtime,
          indexGeneration: "g1",
          coverage: {
            execution: { number, hash, verifiedAtMs: now() },
            local: some({ fromBlock: runtime.manifest.deploymentBlock, throughBlock: number, throughHash: hash }),
            scheduled: none(),
            base: none(),
          },
          capabilities: { routeCheck: true, routeRegistration: false },
        }),
    },
    signal,
  );
  const offline = await statusRead("/api/v1/health", { status: async () => err({ code: "FORK_UNAVAILABLE" }) }, signal);
  if (health.kind === "error" || offline.kind === "error") return failed;
  const healthy: unknown = await health.value.json();
  const unhealthy: unknown = await offline.value.json();
  if (
    !healthy ||
    typeof healthy !== "object" ||
    !("status" in healthy) ||
    !("catalogProtocolVersion" in healthy) ||
    !unhealthy ||
    typeof unhealthy !== "object" ||
    !("status" in unhealthy) ||
    !("code" in unhealthy)
  )
    return failed;
  const catalog = catalogSchema.safeParse({
    stocks: {
      rows,
      total: total.value,
      pages: pages.map((page) => page.rows.length),
      search: { unverified: unverified.address, unavailable: unavailable.address },
    },
    health: {
      status: health.value.status,
      body: { status: healthy.status, catalogProtocolVersion: healthy.catalogProtocolVersion },
    },
    errors: {
      offline: { status: offline.value.status, body: { status: unhealthy.status, code: unhealthy.code } },
      invalid: await send({}),
      stale: await send({ kind: "continue", snapshotId: "expired", cursor: "expired" }),
    },
  });
  return catalog.success
    ? ok({ ...catalog.data, stockLoad: { coldMs: first.value.ms, warmMs } })
    : err({ code: "INVALID_EVIDENCE" });
}
