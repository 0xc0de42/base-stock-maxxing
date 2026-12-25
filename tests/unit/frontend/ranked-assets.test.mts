import assert from "node:assert/strict";
import test from "node:test";
import { none, ok, some } from "@fusion/catalog-contracts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.ts";
import { normalizeCatalog } from "../../../backend/src/assets/normalize.ts";
import { readRankedAssets } from "../../../scripts/demo/ranked-assets.ts";
import { catalogToken } from "../../helpers/catalog-snapshot.mts";
import { silentLogger } from "../../helpers/log.mts";

const origin = new URL("http://127.0.0.1:3176");
const factory = "0x" + "aB".repeat(20);
const address = (index: number) => "0x" + index.toString(16).padStart(40, "0");

/** The real v2 service over a controlled Clanker source, addressed the way the mint script reaches the preview. */
function preview(tokens: number[], status: "healthy" | "stale" = "healthy") {
  const execution = { kind: "source-chain" } as const;
  const service = createAssetLoadServiceV2(async ({ scope, sources: requested = [] }) => {
    assert.deepEqual(requested, ["clanker"]);
    assert.equal(scope.deploymentId, factory.toLowerCase());
    return ok({ execution, dataRevision: "ranked", createdAtMs: Date.now(), clankerRanking: tokens.map(address),
      rows: tokens.toSorted((a, b) => a - b).map(index => normalizeCatalog(
        catalogToken({ token: address(index), name: `Token ${index}`, symbol: `T${index}` }), scope.deploymentId, execution, Date.now())),
      sources: [{ source: "clanker", status, reason: status === "healthy" ? none() : some("upstream-failure"),
        fetchedAtMs: some(Date.now()), enumeration: "partial", refresh: "idle" }] });
  }, { logger: silentLogger });
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:3176/api/v1/load");
    const { status: code, body } = await service(JSON.parse(String(init?.body)));
    return Response.json(body, { status: code });
  };
  return fetcher;
}

test("the ranked mint reads Clanker's order from the backend and keeps the requested count", async () => {
  const result = await readRankedAssets(origin, factory, 3, preview([7, 2, 9, 4]));
  assert(result.kind === "ok");
  assert.deepEqual(result.value, [7, 2, 9].map(index => ({ token: address(index), symbol: `T${index}` })));
});

test("a short, stale or unreachable ranking is an error, never a partial basket", async () => {
  const incomplete = { kind: "error", error: { code: "RANKING_INCOMPLETE" } };
  assert.deepEqual(await readRankedAssets(origin, factory, 3, preview([7, 2])), incomplete);
  assert.deepEqual(await readRankedAssets(origin, factory, 3, preview([7, 2, 9], "stale")), incomplete);
  assert.deepEqual(await readRankedAssets(origin, factory, 3, async () => { throw new Error("offline"); }),
    { kind: "error", error: { code: "NETWORK_ERROR" } });
});
