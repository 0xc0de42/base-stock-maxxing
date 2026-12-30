import assert from "node:assert/strict";
import { test } from "node:test";
import { toBeHex } from "ethers";
import { err, none, some } from "@fusion/catalog-contracts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };
import { decodeClankerLaunch, deployments } from "../../../backend/src/catalog/indexer/events.ts";
import type { IndexResult } from "../../../backend/src/catalog/indexer/contract.ts";

function success<T>(result: IndexResult<T>): T {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return result.value;
}
const log = receipts[0].log;
const token = success(decodeClankerLaunch(log));
const hash = (n: number) => toBeHex(n, 32);

test("Base receipt logs identify the emitter, token, and legacy LP positions without counting presale reservations", () => {
  assert.deepEqual(
    receipts.map((item) => item.version),
    deployments.map((d) => d.version),
  );
  for (const fixture of receipts) {
    const decoded = decodeClankerLaunch(fixture.log);
    if (fixture.version === "v3 presale") {
      // This deployment delegates launches to v3. Its own ownership log is not a launch.
      assert.deepEqual(decoded, err({ code: "WRONG_TOPIC" }));
      continue;
    }
    const launch = success(decoded);
    assert.equal(launch.token, fixture.token);
    assert.equal(launch.version, fixture.version);
    assert.equal(launch.blockNumber, Number(fixture.log.blockNumber));
    assert.equal(launch.transactionHash, fixture.log.transactionHash);
    assert.equal(launch.factory.toLowerCase(), fixture.log.address.toLowerCase());
  }
  assert.deepEqual(token.positionId, some("1119330"));
  assert.deepEqual(success(decodeClankerLaunch(receipts[1].log)).positionId, some("1268295"));
  assert.deepEqual(success(decodeClankerLaunch(receipts[7].log)).symbol, none());
});

test("Clanker launch validation rejects altered, removed, mismatched and noncanonical events but keeps unreadable labels", () => {
  assert.deepEqual(decodeClankerLaunch({ ...log, address: toBeHex(2, 20) }), err({ code: "UNKNOWN_FACTORY" }));
  assert.deepEqual(decodeClankerLaunch({ ...log, topics: receipts[1].log.topics }), err({ code: "WRONG_TOPIC" }));
  for (const patch of [
    { data: "0x12" },
    { data: log.data + "00" },
    { removed: true },
    { blockNumber: "0x1" },
    { logIndex: "0x00" },
    { topics: [...log.topics, hash(2)] },
  ]) {
    assert.deepEqual(decodeClankerLaunch({ ...log, ...patch }), err({ code: "MALFORMED_EVENT" }));
  }
  const unreadable = success(
    decodeClankerLaunch({ ...log, data: log.data.replace("746f6b656e626f74", "ff6f6b656e626f74") }),
  );
  assert.deepEqual(unreadable.name, none());
  assert.equal(unreadable.token, token.token);
});

const fixture = (version: string) => {
  const found = receipts.find((item) => item.version === version);
  if (!found) assert.fail(version);
  return found.log;
};
const v4 = success(decodeClankerLaunch(fixture("v4")));
test("launch events name the pair from v4 on, and earlier events leave it unread", () => {
  assert.deepEqual(v4.pairType, some("WETH"));
  const v5 = fixture("v5");
  assert.deepEqual(success(decodeClankerLaunch({ ...v5, data: hash(0) + v5.data.slice(66) })).pairType, some("ETH"));
  // This v5 launch pairs with another token.
  assert.deepEqual(success(decodeClankerLaunch(fixture("v5"))).pairType, some("OTHER"));
  for (const version of ["v0", "v1", "v2", "v3", "v3.1"])
    assert.deepEqual(success(decodeClankerLaunch(fixture(version))).pairType, none(), version);
});
