import assert from "node:assert/strict";
import { test } from "node:test";
import { numberToHex } from "viem";
import fixtures from "../../../tests/unit/catalog/fixtures/clanker-logs.json" with { type: "json" };
import { historicalLaunch } from "../reader/historical-launch.js";
import { blockHash, contractAddress } from "../src/sources.js";

const pin = {
  blockNumber: 77231149,
  blockHash: numberToHex(1, { size: 32 }),
  instance: numberToHex(2, { size: 32 }),
};
const { log, token } = fixtures[0];
const hint = {
  address: contractAddress.parse(token),
  transaction: blockHash.parse(log.transactionHash),
};
const receipt = { ...log, status: "0x1", logs: [log] };
const block = {
  number: log.blockNumber,
  timestamp: log.blockTimestamp,
  hash: log.blockHash,
  parentHash: pin.instance,
  transactions: [
    ...Array.from({ length: Number(log.transactionIndex) }, (_, i) => numberToHex(i + 1, { size: 32 })),
    log.transactionHash,
  ],
};

await test("a canonical historical receipt identifies the token and its on-chain position", async () => {
  const result = await historicalLaunch("scope", pin, hint, receipt, async () => block);
  assert.equal(result.kind, "ok");
  assert.equal(result.value.launch.token, token);
  assert.equal(result.value.launch.positionId.kind, "some");
  assert.equal(result.value.logIndex, Number(log.logIndex));
});

await test("missing, ambiguous, removed, unrelated and noncanonical launches fail closed", async () => {
  for (const raw of [
    null,
    { ...receipt, status: "0x0" },
    { ...receipt, logs: [] },
    { ...receipt, transactionHash: pin.instance },
    {
      ...receipt,
      logs: [log, { ...log, logIndex: numberToHex(Number(log.logIndex) + 1) }],
    },
    ...[
      { removed: true },
      { address: hint.address },
      { transactionIndex: "0x0" },
      { blockHash: pin.instance },
      { data: "0x" },
    ].map((change) => ({ ...receipt, logs: [{ ...log, ...change }] })),
  ]) {
    assert.equal((await historicalLaunch("scope", pin, hint, raw, async () => block)).kind, "error");
  }
  for (const invalid of [
    null,
    { ...block, hash: pin.instance },
    { ...block, transactions: [] },
    { ...block, number: "0x1" },
  ])
    assert.equal((await historicalLaunch("scope", pin, hint, receipt, async () => invalid)).kind, "error");
  const earlier = { ...pin, blockNumber: Number(log.blockNumber) - 1 };
  assert.equal((await historicalLaunch("scope", earlier, hint, receipt, async () => block)).kind, "error");
  assert.equal(
    (await historicalLaunch("scope", pin, { ...hint, address: log.address }, receipt, async () => block)).kind,
    "error",
  );
});

await test("post-pin receipts and unsupported emitters have separate discovery reasons", async () => {
  const earlier = { ...pin, blockNumber: Number(log.blockNumber) - 1 };
  const postPin = await historicalLaunch("scope", earlier, hint, receipt, async () => block);
  assert.deepEqual(postPin, { kind: "error", error: { code: "POST_PIN" } });
  const unknownFactory = {
    ...receipt,
    logs: [{ ...log, address: hint.address }],
  };
  const unsupported = await historicalLaunch("scope", pin, hint, unknownFactory, async () => block);
  assert.deepEqual(unsupported, {
    kind: "error",
    error: { code: "UNSUPPORTED_FACTORY" },
  });
});

await test("a provider timestamp can explain a missing receipt but cannot override a canonical launch", async () => {
  const bound = {
    ...pin,
    blockNumber: Number(log.blockNumber),
    blockHash: blockHash.parse(log.blockHash),
  };
  const later = { ...hint, deployedAt: Number(log.blockTimestamp) + 1 };
  assert.deepEqual(await historicalLaunch("scope", bound, later, null, async () => block), {
    kind: "error",
    error: { code: "POST_PIN_HINT" },
  });
  assert.equal((await historicalLaunch("scope", bound, later, receipt, async () => block)).kind, "ok");
});
