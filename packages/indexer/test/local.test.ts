import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeAbiParameters,
  numberToHex,
  padHex,
  parseAbiParameters,
  stringToHex,
  toEventSelector,
  zeroAddress,
  zeroHash,
} from "viem";
import { parseIndexerSettings } from "../settings.js";
import {
  creationTopic,
  decodeLocalLog,
  escrowEvents,
  factoryEvents,
  launchTopic,
  nativeEvents,
  vaultEvents,
} from "../src/events.js";
import { label } from "../src/initialization.js";
import { localSources } from "../src/sources.js";
import { validateLocalBatch } from "../src/transport.js";

const address = (i: number) => numberToHex(i, { size: 20 });
const word = (i: number) => numberToHex(i, { size: 32 });
const deployment = {
  chainId: 31337,
  settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  contracts: { factory: address(1), implementation: address(2), executor: address(3) },
  deploymentBlock: 50,
  anchorHash: word(50),
  codeHashes: { factory: word(1), implementation: word(2), executor: word(3) },
};
const active = {
  ...deployment,
  issuanceModel: "clanker-vault",
  executionVersion: 5,
  routePolicyVersion: 1,
  executorDeployment: { deploymentBlock: 49, anchorHash: word(49), verifier: address(7) },
};
const previous = {
  ...deployment,
  contracts: { ...deployment.contracts, factory: address(4) },
  deploymentBlock: 30,
  anchorHash: word(30),
  issuanceModel: "clanker-vault",
  executionVersion: 5,
};
const legacy = {
  ...previous,
  contracts: { ...deployment.contracts, factory: address(5) },
  deploymentBlock: 20,
  anchorHash: word(20),
  issuanceModel: "deposit",
  executionVersion: 2,
};
const native = { ...legacy, contracts: { ...deployment.contracts, factory: address(6) }, issuanceModel: "native" };
const sources = localSources.parse([active, previous, legacy, native]);

await test("fork configuration binds all sources to the same pin and starts at the earliest deployment", () => {
  const settings = {
    DATABASE_URL: "postgresql://ponder:secret@127.0.0.1:5432/indexer_fixture",
    DATABASE_SCHEMA: "ponder_g3",
    CHAIN_SCOPE_ID: "fixture:31337",
    INDEX_GENERATION_ID: "g3",
    PONDER_LOCAL_RPC_URL: "http://127.0.0.1:8545",
    PONDER_LOCAL_SOURCES: JSON.stringify(sources),
    PONDER_LOCAL_PIN: JSON.stringify({ blockNumber: 19, blockHash: word(19), instance: word(10) }),
  };
  const result = parseIndexerSettings(settings);
  assert.equal(result.kind, "ok");
  assert.equal(result.value.mode, "local");
  assert.equal(result.value.startBlock, 20);
  assert.equal(result.value.anchorHash, legacy.anchorHash);
  const single = parseIndexerSettings({ ...settings, PONDER_LOCAL_SOURCES: JSON.stringify([active]) });
  assert.equal(single.kind, "ok");
  assert.equal(single.value.startBlock, active.executorDeployment.deploymentBlock);
  assert.equal(single.value.anchorHash, active.executorDeployment.anchorHash);
  for (const changed of [
    { PONDER_FACTORY_ADDRESS: address(1) },
    { PONDER_END_BLOCK: "49" },
    { PONDER_LOCAL_SOURCES: "not a list" },
    ...[
      [],
      [active, active],
      [legacy],
      [active, native, legacy],
      [active, { ...legacy, chainId: 8453 }],
      [{ ...active, routePolicyVersion: undefined }],
      [{ ...active, executorDeployment: undefined }],
      [{ ...active, executorDeployment: { ...active.executorDeployment, deploymentBlock: 19 } }],
      [{ ...active, executorDeployment: { ...active.executorDeployment, deploymentBlock: 51 } }],
      [{ ...active, executorDeployment: { ...active.executorDeployment, verifier: zeroAddress } }],
      [{ ...active, deploymentBlock: 19 }],
      [{ ...active, contracts: { ...active.contracts, executor: zeroAddress } }],
      [{ ...active, codeHashes: { ...active.codeHashes, implementation: zeroHash } }],
    ].map((entries) => ({ PONDER_LOCAL_SOURCES: JSON.stringify(entries) })),
  ])
    assert.equal(parseIndexerSettings({ ...settings, ...changed }).kind, "error");
});

// Independent topic and indexed-argument snapshot from the compiled V5,
// IndexVault, VaultFeeEscrow and FusionClankerFactory artifacts.
await test("selected ABI topics and indexed positions match the Solidity artifacts", () => {
  const entries = [...factoryEvents, ...vaultEvents, ...escrowEvents, ...nativeEvents];
  assert.deepEqual(
    entries.map((item) => [
      item.name,
      toEventSelector(item),
      item.inputs.map((arg) => ("indexed" in arg && arg.indexed ? "1" : "0")).join(""),
    ]),
    [
      ["PortfolioCreated", "0xbeae0b798d25fffbbbe224aa364ae810d568f3a94974aa2fdd09560766220871", "11100"],
      ["Transfer", "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", "110"],
      ["Deposited", "0xd163415482450aa80cb7b7efbed177fa5a0e04598b7c33192e722a4274a225c6", "1000"],
      ["Redeemed", "0xd4fe30e0dfe75bc29d5bfbc1f4a10133848ddb5322b8117cca9103e23440e5e6", "1000"],
      ["Closed", "0x1cdde67b72a90f19919ac732a437ac2f7a10fc128d28c2a6e525d89ce5cd9d3a", ""],
      ["CashReinvested", "0x1166c0b64e34e3965fb80683d8d3abdb5afffd4618ba7d4680fe5c8885748e5b", "1000"],
      ["FeeCharged", "0x3e6be7c3e6f00f4f85911f5d4b9f5d21f8f227b855f46476992fc8081b025800", "1100000"],
      ["Credited", "0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5", "110"],
      ["Claimed", "0x913c992353dc81b7a8ba31496c484e9b6306bd2f6c509a649a38fdf5e1c953b2", "1110"],
      ["CreatorRecipientUpdated", "0xbb74d0c235ea10babbd176470489b5ae4a823b51e87997b30eed8e6a4284fbbd", "11"],
      ["PortfolioLaunched", "0x0b701fd5efe5d17b1eac9fe5691a6fd24539f91157d314a34d18c7ba4f2896b5", "1110000"],
    ],
  );
});

await test("the transport coalesces duplicate positions and rejects mismatched filters or ambiguous data", () => {
  const request = { address: active.contracts.factory, topics: [creationTopic], fromBlock: "0x32", toBlock: "0x34" };
  const row = {
    address: active.contracts.factory,
    logIndex: "0x1",
    transactionIndex: "0x0",
    removed: false,
    blockNumber: "0x33",
    blockHash: word(51),
    transactionHash: word(12),
    topics: [creationTopic, word(7), word(8), word(8)],
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256"), [100n, 1n]),
  };
  assert.deepEqual(validateLocalBatch(request, [row, row], sources), { kind: "ok", value: [row] });
  assert.equal(validateLocalBatch({}, [row], sources).kind, "error");
  assert.equal(validateLocalBatch(request, [row, { ...row, transactionHash: word(13) }], sources).kind, "error");
  for (const change of [
    { blockNumber: "0x30" },
    { blockNumber: "0x35" },
    { address: previous.contracts.factory },
    { topics: [launchTopic, ...row.topics.slice(1)] },
    { topics: [creationTopic, word(7), word(8), word(9)] },
    { data: row.data + "00" },
    { data: "0x" },
    { removed: true },
  ])
    assert.equal(validateLocalBatch(request, [{ ...row, ...change }], sources).kind, "error");
});

await test("native registry permits separate tokens while in-kind trades preserve a zero quote", () => {
  const launched = decodeLocalLog({
    topics: [launchTopic, word(7), word(8), word(9)],
    data: encodeAbiParameters(parseAbiParameters("bytes32,uint256,uint256,bytes32"), [word(1), 50n, 5n, word(2)]),
  });
  assert.equal(launched.kind, "ok");
  assert.equal(launched.value.eventName, "PortfolioLaunched");
  assert.notEqual(launched.value.args.vault, launched.value.args.token);
  const inKind = decodeLocalLog({
    topics: [toEventSelector(vaultEvents[2]), padHex(address(7))],
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256[]"), [50n, 0n, [1n, 0n]]),
  });
  assert.equal(inKind.kind, "ok");
  assert.equal(inKind.value.eventName, "Redeemed");
  assert.equal(inKind.value.args.receivedQuote, 0n);
});

await test("fee splits and indexed escrow recipients are unambiguous", () => {
  const topics = [toEventSelector(vaultEvents[5]), word(7), word(1)];
  const fee = (total: bigint) =>
    encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,uint256,uint256"), [100n, total, 2n, 1n, 4n]);
  assert.equal(decodeLocalLog({ topics, data: fee(7n) }).kind, "ok");
  assert.equal(decodeLocalLog({ topics, data: fee(8n) }).kind, "error");
  assert.equal(decodeLocalLog({ topics: [...topics, word(2)], data: fee(7n) }).kind, "error");
  assert.equal(
    decodeLocalLog({ topics: [toEventSelector(escrowEvents[1]), word(1), word(2)], data: word(5) }).kind,
    "error",
  );
});

await test("invalid or NUL-containing labels remain absent without replacing valid Unicode", () => {
  assert.deepEqual(label(stringToHex("株券 🚀")), { kind: "some", value: "株券 🚀" });
  for (const value of ["0xff", "0x00", "0xc080", stringToHex("a\0b"), stringToHex("   ")] as const)
    assert.deepEqual(label(value), { kind: "none" });
});
