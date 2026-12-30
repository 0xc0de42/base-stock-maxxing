import assert from "node:assert/strict";
import test from "node:test";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { encodeAbiParameters, encodeFunctionResult, multicall3Abi, numberToHex, parseAbiParameters, toHex } from "viem";
import fixtures from "../../../tests/unit/catalog/fixtures/clanker-logs.json" with { type: "json" };
import type { Request } from "../src/base/archive.js";
import { decodeClankerLaunch, deployments, earliestDeploymentBlock, pairTypeOf } from "../src/base/events.js";
import { enrich } from "../src/base/enrichment.js";
import { checkReceipts, readLogs } from "../src/base/receipts.js";
import { resolveWindow } from "../src/base/window.js";
import { parseIndexerSettings } from "../settings.js";

const hash = (height: number) => numberToHex(height, { size: 32 });
const address = (value: number) => numberToHex(value, { size: 20 });
const pin = { blockNumber: 73_277_761, blockHash: hash(73_277_761), instance: hash(40) };
const url = "http://127.0.0.1:8546";
const settings = { url, pin, hours: 1 };
const height = pin.blockNumber + 1;
const config = {
  DATABASE_URL: "postgresql://ponder:secret@127.0.0.1:5432/indexer_fixture",
  DATABASE_SCHEMA: "ponder_g5",
  CHAIN_SCOPE_ID: "fixture",
  INDEX_GENERATION_ID: "g5",
  PONDER_LOCAL_RPC_URL: "http://127.0.0.1:8545",
  PONDER_BASE_RPC_URL: url,
  PONDER_LOCAL_PIN: JSON.stringify(pin),
  CLANKER_INDEX_ENABLED: "1",
  PONDER_LOCAL_SOURCES: JSON.stringify([
    {
      chainId: 31337,
      settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      contracts: { factory: address(1), implementation: address(2), executor: address(3) },
      deploymentBlock: height + 1,
      anchorHash: hash(height + 1),
      codeHashes: { factory: hash(1), implementation: hash(2), executor: hash(3) },
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      routePolicyVersion: 1,
      executorDeployment: { deploymentBlock: height, anchorHash: hash(height), verifier: address(7) },
    },
  ]),
};

await test("only an enabled pinned local deployment can open the archive for 1 to 168 whole hours", () => {
  for (const hours of [undefined, "1", "168"]) {
    const result = parseIndexerSettings({ ...config, CLANKER_BACKFILL_HOURS: hours });
    assert.equal(result.kind, "ok");
    assert.equal(result.value.mode, "local");
    assert.deepEqual(result.value.base, some({ ...settings, hours: Number(hours ?? 1) }));
  }
  for (const change of [
    { PONDER_LOCAL_PIN: undefined },
    { CLANKER_INDEX_ENABLED: "0" },
    { CLANKER_INDEX_ENABLED: "true" },
    { PONDER_BASE_RPC_URL: config.PONDER_LOCAL_RPC_URL },
    { PONDER_BASE_RPC_URL: "http://archive.example.org" },
    { PONDER_BASE_RPC_URL: "https://user:pass@archive.example.org" },
    { CATALOG_INDEX_FROM_BLOCK: "66837943" },
    { CLANKER_BASE_RPC_URL: url },
    { CLANKER_INDEX_FILE: "legacy.sqlite" },
    ...["", "0", "-1", "1.5", "01", "169", "2e1"].map((hours) => ({ CLANKER_BACKFILL_HOURS: hours })),
  ]) {
    assert.equal(parseIndexerSettings({ ...config, ...change }).kind, "error");
  }
});

function block(height: number) {
  return {
    number: numberToHex(height),
    hash: hash(height),
    parentHash: hash(height - 1),
    timestamp: numberToHex(Math.ceil((height - 1) / 5)),
  };
}
const headers: Request = async (method, [n]) => ok(method === "eth_chainId" ? "0x2105" : block(Number(n)));

await test("strict lower timestamp bound with adjacent equal block times, changed pin and factory lifetime", async () => {
  const start = await resolveWindow(settings, async (method, params) => {
    if (method === "eth_getBlockByNumber") assert.ok(Number(params[0]) >= pin.blockNumber - 18_000);
    return headers(method, params);
  });
  assert.equal(start.kind, "ok");
  assert.equal(start.value.start.number, 73_259_762);
  assert.equal(start.value.start.timestamp, start.value.cutoff + 1);
  assert.equal(start.value.sources.length, 8);
  const newTip = 53_331_390;
  const earlier = await resolveWindow(
    { ...settings, pin: { ...pin, blockNumber: newTip, blockHash: hash(newTip) } },
    headers,
  );
  assert.equal(earlier.kind, "ok");
  assert.ok(earlier.value.sources.some((d) => d.firstBlock > earlier.value.start.number && d.firstBlock <= newTip));
  const before = earliestDeploymentBlock - 1;
  const empty = await resolveWindow(
    { ...settings, pin: { ...pin, blockNumber: before, blockHash: hash(before) } },
    headers,
  );
  assert.equal(empty.kind, "ok");
  assert.equal(empty.value.start.number, before);
  assert.deepEqual(empty.value.sources, []);
});

await test("missing, contradictory, noncanonical and changed pin headers withhold the window", async () => {
  for (const invalid of [
    null,
    { ...block(pin.blockNumber), hash: hash(80) },
    block(19),
    { ...block(pin.blockNumber), timestamp: "0x00" },
  ]) {
    let tipReads = 0;
    const result = await resolveWindow(settings, async (method, params) => {
      if (Number(params[0]) === pin.blockNumber && ++tipReads === 2) return ok(invalid);
      return headers(method, params);
    });
    assert.equal(result.kind, "error");
  }
  assert.equal((await resolveWindow(settings, async () => ok("0x7a69"))).kind, "error");
  assert.equal(
    (
      await resolveWindow(settings, async (method, args) => {
        if (Number(args[0]) === 73_259_761) return ok({ ...block(73_259_761), hash: hash(38) });
        return headers(method, args);
      })
    ).kind,
    "error",
  );
});

await test("the zero currency in a V5 launch means ETH and remains distinct from a missing pair", () => {
  const fixture = fixtures.find((row) => row.version === "v5");
  assert.ok(fixture);
  const launch = decodeClankerLaunch({ ...fixture.log, data: hash(0) + fixture.log.data.slice(66) });
  assert.equal(launch.kind, "ok");
  assert.deepEqual(launch.value.paired, some(address(0)));
  assert.equal(pairTypeOf(address(0)), "ETH");
  assert.equal(pairTypeOf(address(1)), "OTHER");
});

await test("authenticate eight factories and six topics, keeping identity independent of UTF-8 labels", () => {
  assert.equal(new Set(deployments.map((d) => d.tokenCreatedTopic)).size, 6);
  for (const fixture of fixtures) {
    const launch = decodeClankerLaunch(fixture.log);
    if (fixture.version === "v3 presale") assert.deepEqual(launch, err({ code: "WRONG_TOPIC" }));
    else {
      assert.equal(launch.kind, "ok");
      assert.equal(launch.value.token, fixture.token);
      assert.equal(launch.value.version, fixture.version);
    }
  }
  const { log } = fixtures[0];
  const invalid = decodeClankerLaunch({ ...log, data: log.data.replace("746f6b656e626f74", "ff6f6b656e626f74") });
  assert.equal(invalid.kind, "ok");
  assert.deepEqual(invalid.value.name, none());
  assert.deepEqual(invalid.value.symbol, some("CLANKER"));
  assert.deepEqual(invalid.value.positionId, some(1119330n));
  for (const patch of [
    { address: address(10) },
    { topics: fixtures[1].log.topics },
    { data: log.data + "00" },
    { data: log.data.replace(invalid.value.token.slice(2), "0".repeat(40)) },
    { removed: true },
    { blockNumber: "0x1" },
    { logIndex: "0x00" },
    { topics: [...log.topics, hash(99)] },
  ])
    assert.equal(decodeClankerLaunch({ ...log, ...patch }).kind, "error");
});

await test("split provider limits and round caps, accepting only a full ordered receipt set", async () => {
  const resolved = await resolveWindow(settings, headers);
  assert.equal(resolved.kind, "ok");
  const tx = hash(99);
  const n = pin.blockNumber;
  const header = { ...block(n), transactions: [tx, hash(100)] };
  const rows = Array.from({ length: 11 }, (_, i) => ({
    ...fixtures[0].log,
    blockNumber: numberToHex(n),
    blockHash: pin.blockHash,
    transactionHash: tx,
    transactionIndex: "0x0",
    logIndex: numberToHex(i),
  }));
  const receipts = [
    {
      blockNumber: header.number,
      blockHash: header.hash,
      transactionHash: tx,
      transactionIndex: "0x0",
      status: "0x1",
      logs: rows,
    },
    {
      blockNumber: header.number,
      blockHash: header.hash,
      transactionHash: hash(100),
      transactionIndex: "0x1",
      status: "0x0",
      logs: [],
    },
  ];
  let attempts = 0;
  const request: Request = async (method, params) => {
    if (method === "eth_getBlockByNumber") return ok(header);
    if (method === "eth_getBlockReceipts") return ok(receipts);
    attempts++;
    const [range] = params;
    assert.ok(typeof range === "object" && range && "toBlock" in range);
    if (attempts === 1) return err({ code: "ARCHIVE_UNAVAILABLE" });
    return ok(Number(range.toBlock) === n ? rows.slice(0, 10) : []);
  };
  const logs = await readLogs(request, resolved.value, n - 9, n);
  assert.equal(logs.kind, "ok");
  assert.equal(logs.value.length, 11);
  assert.ok(attempts > 2);
  for (const invalid of [
    receipts.slice(0, 1),
    receipts.toReversed(),
    [{ ...receipts[0], status: "0x0" }, receipts[1]],
    [{ ...receipts[0], logs: rows.slice(1) }, receipts[1]],
    [receipts[0], { ...receipts[1], transactionHash: tx }],
  ]) {
    assert.deepEqual(checkReceipts(header, invalid), err({ code: "INCOMPLETE_RECEIPTS" }));
  }
  assert.equal((await readLogs(request, resolved.value, n - 10, n)).kind, "error");
  assert.equal((await readLogs(request, resolved.value, n, n + 1)).kind, "error");
});

await test("block-pinned metadata and LP positions fail independently and retry only the missing input", async () => {
  const first = decodeClankerLaunch(fixtures[0].log);
  const last = decodeClankerLaunch(fixtures[7].log);
  assert.ok(first.kind === "ok" && last.kind === "ok");
  const weth = "0x4200000000000000000000000000000000000006";
  const lp = encodeAbiParameters(
    parseAbiParameters("uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128"),
    [0n, address(8), first.value.token, weth, 500, 0, 0, 0n, 0n, 0n, 0n, 0n],
  );
  const name = encodeAbiParameters(parseAbiParameters("bytes"), [toHex("Coin")]);
  let positions = 0;
  let labels = 0;
  const request: Request = async (method, [call, selector]) => {
    assert.equal(method, "eth_call");
    assert.deepEqual(selector, { blockHash: pin.blockHash, requireCanonical: true });
    assert.ok(call && typeof call === "object" && "data" in call && typeof call.data === "string");
    let results;
    if (call.data.includes("99fbab88")) {
      positions++;
      results = [{ success: true, returnData: lp }];
    } else {
      labels++;
      const missing = { success: false, returnData: toHex("") };
      results = labels === 1 ? [{ success: true, returnData: name }, missing] : [missing];
    }
    return ok(
      encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result: [{ success: true, returnData: numberToHex(8453, { size: 32 }) }, ...results],
      }),
    );
  };
  const [legacy, native] = await enrich(request, pin.blockHash, [first.value, last.value]);
  assert.equal(positions, 1);
  assert.equal(labels, 2);
  assert.deepEqual(legacy.position, some({ token0: first.value.token, token1: weth, fee: 500 }));
  assert.deepEqual(native.name, some("Coin"));
  assert.deepEqual(native.symbol, none());
});
