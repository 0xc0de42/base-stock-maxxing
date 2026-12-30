import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, numberToHex, padHex, parseAbiParameters, zeroHash } from "viem";
import { eventId, inspectCreation, validateFactoryBatch } from "../src/creation.js";

const factory = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const creator = "0x3333333333333333333333333333333333333333";
const position = {
  blockHash: numberToHex(1, { size: 32 }),
  blockNumber: 15n,
  transactionHash: numberToHex(2, { size: 32 }),
  transactionIndex: 1,
};
const shares = 98n * 10n ** 18n;
const spent = 100_000_000n;
const amounts = [38_000_000n, 60_000_000n];
const indexedCreator = padHex(creator);
const indexedVault = padHex(vault);
// Actual V5 topic hashes from the local deployment. Do not derive these
// from the ABI under test.
const mint = {
  ...position,
  logIndex: 5,
  removed: false,
  address: vault,
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", zeroHash, indexedCreator],
  data: numberToHex(shares, { size: 32 }),
};
const deposit = {
  ...mint,
  logIndex: 6,
  topics: ["0xd163415482450aa80cb7b7efbed177fa5a0e04598b7c33192e722a4274a225c6", indexedCreator],
  data: encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256[]"), [shares, spent, amounts]),
};
const creation = {
  ...mint,
  logIndex: 7,
  address: factory,
  topics: [
    "0xbeae0b798d25fffbbbe224aa364ae810d568f3a94974aa2fdd09560766220871",
    indexedCreator,
    indexedVault,
    indexedVault,
  ],
  data: encodeAbiParameters(parseAbiParameters("uint256, uint256"), [shares, spent]),
};
const callback = { ...position, from: creator, to: factory, blockTimestamp: 123n, log: creation };
const receipt = { ...position, from: creator, to: factory, status: "success", logs: [mint, deposit, creation] };

await test("creation uses exactly the earlier vault seed and preserves raw units and constituent order", () => {
  const logs = [{ ...deposit, logIndex: 4, address: factory }, ...receipt.logs, { ...deposit, logIndex: 8 }];
  const result = inspectCreation(factory, callback, { ...receipt, logs });
  if (result.kind === "error") assert.fail(result.error.code);
  const seed = result.value;
  assert.equal(seed.vault, vault);
  assert.equal(seed.creator, creator);
  assert.equal(seed.shares, shares);
  assert.equal(seed.spent, spent);
  assert.deepEqual(seed.amounts, amounts);
  assert.equal(seed.deposit.logIndex, 6);
  assert.equal(seed.creation.logIndex, 7);
  const id = eventId("dev", position.blockHash, position.transactionHash, seed.creation);
  assert.notEqual(id, eventId("dev", position.blockHash, position.transactionHash, seed.deposit));
  assert.notEqual(id, eventId("other", position.blockHash, position.transactionHash, seed.creation));
  assert.notEqual(id, eventId("dev", numberToHex(3, { size: 32 }), position.transactionHash, seed.creation));
});

await test("missing or conflicting receipt identity and position block coverage", () => {
  const invalid = [
    null,
    { ...receipt, status: "reverted" },
    { ...receipt, blockHash: position.transactionHash },
    { ...receipt, blockNumber: 16n },
    { ...receipt, transactionHash: position.blockHash },
    { ...receipt, transactionIndex: 3 },
    { ...receipt, from: vault },
    { ...receipt, to: null },
    { ...receipt, logs: [mint, { ...deposit, transactionHash: position.blockHash }, creation] },
    { ...receipt, logs: [mint, { ...deposit, removed: true }, creation] },
    { ...receipt, logs: [mint, mint, deposit, creation] },
    { ...receipt, logs: [mint, { ...deposit, logIndex: 8 }, creation] },
    { ...receipt, logs: [mint, deposit, { ...creation, data: "0x" }] },
    { ...receipt, logs: [mint, deposit, { ...creation, address: vault }] },
    { ...receipt, logs: [mint, deposit, { ...creation, topics: [...creation.topics].reverse() }] },
  ];
  for (const evidence of invalid) {
    assert.deepEqual(inspectCreation(factory, callback, evidence), {
      kind: "error",
      error: { code: "INVALID_RECEIPT" },
    });
  }
});

await test("a mint and a deposit must agree with the factory evidence and precede registration exactly once", () => {
  const invalid = [
    [{ ...mint, address: factory }, deposit, creation],
    [mint, { ...deposit, address: factory }, creation],
    [{ ...mint, logIndex: 4 }, mint, deposit, creation],
    [{ ...mint, logIndex: 4 }, { ...deposit, logIndex: 5 }, deposit, creation],
    [{ ...deposit, logIndex: 5 }, { ...mint, logIndex: 6 }, creation],
    [{ ...mint, topics: [mint.topics[0], indexedVault, indexedCreator] }, deposit, creation],
    [{ ...mint, topics: [mint.topics[0], zeroHash, indexedVault] }, deposit, creation],
    [{ ...mint, data: zeroHash }, deposit, creation],
    [mint, { ...deposit, topics: [deposit.topics[0], indexedVault] }, creation],
    [mint, { ...deposit, data: "0x01" }, creation],
    [mint, { ...deposit, data: deposit.data + "00" }, creation],
    ...(
      [
        [shares, 0n, amounts],
        [1n, spent, amounts],
        [shares, spent, []],
        [shares, spent, [0n]],
      ] as const
    ).map((args) => [
      mint,
      { ...deposit, data: encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256[]"), args) },
      creation,
    ]),
  ];
  for (const logs of invalid) {
    assert.deepEqual(inspectCreation(factory, callback, { ...receipt, logs }), {
      kind: "error",
      error: { code: "INVALID_SEED" },
    });
  }
});

await test("the factory transport accepts empty ranges and rejects a bad log anywhere in a batch", () => {
  const raw = { ...creation, blockNumber: "0xf", transactionIndex: "0x1", logIndex: "0x7" };
  assert.equal(validateFactoryBatch([], factory).kind, "ok");
  assert.equal(validateFactoryBatch([raw], factory).kind, "ok");
  for (const invalid of [
    { address: vault },
    { blockHash: zeroHash },
    { transactionHash: null },
    { removed: true },
    { logIndex: "0x" },
    { data: "0x00" },
    { data: creation.data + "00" },
    { topics: [zeroHash, indexedCreator, indexedVault, indexedVault] },
    { topics: [creation.topics[0], indexedCreator, indexedVault] },
    { topics: [creation.topics[0], indexedCreator, indexedVault, indexedCreator] },
    { topics: [creation.topics[0], zeroHash, indexedVault, indexedVault] },
  ]) {
    assert.deepEqual(validateFactoryBatch([raw, { ...raw, ...invalid }], factory), {
      kind: "error",
      error: { code: "INVALID_FACTORY_LOG" },
    });
  }
});
