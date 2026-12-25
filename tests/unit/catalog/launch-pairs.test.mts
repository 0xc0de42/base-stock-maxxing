import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AbiCoder, toBeHex } from "ethers";
import { none, some } from "@fusion/catalog-contracts";
import { baseRpc, decodeClankerLaunch, openClankerIndex, startPairBackfill, type ClankerIndex, type ClankerLaunch,
  type IndexError, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { BASE_USDC, BASKET_WETH } from "../../../packages/fusion-read/src/routeQuotes.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };

function success<T>(result: IndexResult<T>): T {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return result.value;
}
const fixture = (version: string) => {
  const found = receipts.find(item => item.version === version);
  if (!found) assert.fail(version);
  return found.log;
};
const legacy = success(decodeClankerLaunch(fixture("v0")));
const v4 = success(decodeClankerLaunch(fixture("v4")));
const position = (token0: string, token1: string) =>
  AbiCoder.defaultAbiCoder().encode(["uint96", "address", "address", "address", "uint24"], [0, toBeHex(0, 20), token0, token1, 10000]);
const receipt = (log: typeof receipts[number]["log"]) => ({ ...log, logs: [log], status: "0x1" });

type Call = { id: number; method: string; params: unknown[] };
/** `answer` returns undefined for a call the node rejects. */
function node(answer: (call: Call) => unknown) {
  return baseRpc(backendSettings(), basePin, async (_input, init) => {
    const body: Call | Call[] = JSON.parse(String(init?.body));
    const replies = [body].flat().map(call => {
      const result = call.method === "eth_chainId" ? "0x7a69" : answer(call);
      return { jsonrpc: "2.0", id: call.id, ...(result === undefined ? { error: { code: 3, message: "execution reverted" } } : { result }) };
    });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  });
}
function pairOf(index: ClankerIndex, launch: ClankerLaunch) {
  const { revision } = success(index.reader.status());
  return success(index.reader.lookup(revision, [launch.token]))[0]?.pairType;
}

test("launch events name the pair from v4 on, and earlier events leave it unread", () => {
  assert.deepEqual(v4.pairType, some("WETH"));
  // This v5 launch pairs with another token.
  assert.deepEqual(success(decodeClankerLaunch(fixture("v5"))).pairType, some("OTHER"));
  for (const version of ["v0", "v1", "v2", "v3", "v3.1"])
    assert.deepEqual(success(decodeClankerLaunch(fixture(version))).pairType, none(), version);
});

test("pair reads use the LP position on either side, reread v4 events and reject a foreign position", async () => {
  const other = toBeHex(9, 20);
  for (const [result, expected] of [
    [position(legacy.token, BASKET_WETH), some("WETH")], [position(BASE_USDC, legacy.token), some("USDC")],
    [position(legacy.token, other), some("OTHER")], [position(BASE_USDC, BASKET_WETH), none()], ["0x", none()],
  ] as const) {
    const rpc = node(({ method, params }) => {
      assert.equal(method, "eth_call");
      assert.equal(params[1], "0x" + legacy.blockNumber.toString(16));
      return result;
    });
    assert.deepEqual(success(await rpc.pairTypes([legacy])), [expected]);
  }
  const rpc = node(({ method }) => method === "eth_call" ? position(legacy.token, BASKET_WETH) : receipt(fixture("v4")));
  assert.deepEqual(success(await rpc.pairTypes([v4, legacy])), [some("WETH"), some("WETH")]);
  const recorded = { ...legacy };
  await rpc.enrich([recorded]);
  assert.deepEqual(recorded.pairType, some("WETH"));
});

test("a file written before the pair column keeps its launches, and the backfill resumes after a restart", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const dir = mkdtempSync(join(tmpdir(), "launch-pairs-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "catalog.sqlite");
  const unreadable = { ...legacy, token: toBeHex(5, 20), positionId: some("5"), logIndex: legacy.logIndex + 1 };
  const before = success(openClankerIndex(path, earliestDeploymentBlock));
  success(before.record([legacy, unreadable, v4]));
  success(before.close());
  const old = new DatabaseSync(path);
  old.exec("DROP INDEX unpaired; ALTER TABLE launches DROP COLUMN pairType");
  old.close();

  let index = success(openClankerIndex(path, earliestDeploymentBlock));
  assert.equal(success(index.reader.status()).total, 3);
  for (const launch of [legacy, unreadable, v4]) assert.deepEqual(pairOf(index, launch), none());
  const calls: number[] = [];
  const rpc = node(({ method, params }) => {
    calls.push(1);
    if (method === "eth_getTransactionReceipt") return receipt(fixture("v4"));
    return JSON.stringify(params).includes(BigInt(5).toString(16).padStart(64, "0")) ? undefined : position(legacy.token, BASKET_WETH);
  });
  const errors: IndexError["code"][] = [];
  let backfill = startPairBackfill(index, rpc, error => errors.push(error.code));
  async function advance(turns: number) {
    for (let i = 0; i < turns; i++) {
      t.mock.timers.tick(1_000);
      for (let j = 0; j < 20; j++) await new Promise(resolve => setImmediate(resolve));
    }
  }
  await advance(6);
  assert.deepEqual(pairOf(index, legacy), some("WETH"));
  assert.deepEqual(pairOf(index, v4), some("WETH"));
  assert.deepEqual(pairOf(index, unreadable), none());
  assert.deepEqual([...new Set(errors)], ["RPC_FAILURE"]);
  await backfill.stop();
  success(index.close());

  index = success(openClankerIndex(path, earliestDeploymentBlock));
  assert.deepEqual(pairOf(index, legacy), some("WETH"));
  assert.deepEqual(success(index.unpaired(10, [])).map(launch => launch.token), [unreadable.token]);
  calls.length = 0;
  backfill = startPairBackfill(index, rpc, () => undefined);
  await advance(6);
  assert.equal(calls.length, 1);
  await backfill.stop();
  success(index.close());
});
