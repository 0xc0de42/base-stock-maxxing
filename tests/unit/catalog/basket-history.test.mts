import assert from "node:assert/strict";
import test from "node:test";
import { Interface, toBeHex } from "ethers";
import { assetRowSchema, type BasketHistory } from "@fusion/catalog-contracts";
import { accountTrades, type TradeLog } from "../../../backend/src/assets/basketTrades.ts";
import { projectFusion, type FusionCollection } from "../../../backend/src/assets/fusion.ts";
import { integer, valueVault } from "../../../backend/src/assets/spotBacking.ts";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { applyBasketHistory, sampleMarks, type TimedMark } from "../../../backend/src/assets/basketPerformance.ts";

const abi = new Interface([
  ...INDEX_FACTORY_ABI,
  ...INDEX_VAULT_ABI,
  "event CashReinvested(address indexed operator,uint256 proportionalShares,uint256 spentQuote,uint256[] amounts)",
]);
const [factory, parent, child, buyer] = [1, 2, 3, 4].map((x) => toBeHex(x, 20));
const now = 1800000000,
  day = 86400;
const header = (number: number, salt = 0) => ({
  number,
  hash: toBeHex(number + salt, 32),
  timestamp: number === 1 ? now - 365 * day : now + (number - 2) * day,
});
const shares = (n: number) => BigInt(n) * 10n ** 18n;
const quote = (n: number) => BigInt(n) * 1000000n;
function event(
  height: number,
  index: number,
  address: string,
  name: string,
  holder: string,
  amount: number,
  supply = 100,
): TradeLog {
  const fragment = abi.getEvent(name);
  assert.ok(fragment);
  const args =
    name === "PortfolioCreated"
      ? [buyer, holder, holder, shares(supply), quote(amount)]
      : [holder, shares(supply), quote(amount), [1]];
  return {
    ...abi.encodeEventLog(fragment, args),
    address,
    index,
    removed: false,
    blockNumber: height,
    blockHash: header(height).hash,
    transactionHash: toBeHex(height + 100, 32),
  };
}
const seed = [event(1, 0, child, "Deposited", buyer, 2), event(1, 1, factory, "PortfolioCreated", child, 2)];
const buy = [
  event(2, 0, child, "Deposited", parent, 40),
  event(2, 1, parent, "Deposited", buyer, 100),
  event(2, 2, factory, "PortfolioCreated", parent, 100),
];
const sell = [event(3, 0, child, "Redeemed", parent, 20), event(3, 1, parent, "Redeemed", buyer, 60)];
const times = new Map([
  [1, (now - 365 * day) * 1000],
  [2, now * 1000],
  [3, (now + 1) * 1000],
]);
function totals(events: TradeLog[]) {
  const ledger = accountTrades([...seed, ...events], new Set([factory]), times, (now + 1) * 1000);
  assert.equal(ledger.kind, "ok");
  return ledger.value;
}
test("purchases after refunds, net sales and factory seed records count once across replays", () => {
  const first = totals(buy);
  assert.equal(first.platform, quote(100));
  assert.equal(first.baskets.get(child)?.nested, quote(40));
  const second = totals([...buy, ...sell, ...sell, ...buy]);
  assert.equal(second.platform, quote(160));
  assert.equal(second.baskets.get(parent)?.direct, quote(160));
  assert.equal(second.baskets.get(child)?.nested, quote(60));
});
test("separate same-transaction fills, direct trading, unrelated emitters and cash reinvestment", () => {
  const result = totals([
    ...buy,
    event(3, 0, child, "Deposited", buyer, 8),
    event(3, 1, child, "Deposited", buyer, 8),
    event(3, 2, child, "Deposited", parent, 5),
    event(3, 3, parent, "CashReinvested", buyer, 7),
    event(3, 4, buyer, "Deposited", buyer, 50),
  ]);
  assert.equal(result.platform, quote(116));
  assert.deepEqual(result.baskets.get(child), { direct: quote(16), nested: quote(40), internal: quote(5) });
  assert.equal(accountTrades([...seed, ...buy, sell[0]], new Set([factory]), times, (now + 1) * 1000).kind, "error");
});

test("a factory or basket log that doesn't decode makes the trade history invalid, not an exception", () => {
  const [creation, deposit] = [seed[1], seed[0]],
    dirty = "0x" + "ff".repeat(32);
  for (const logs of [
    [deposit, { ...creation, data: "0x" }],
    [deposit, { ...creation, topics: [creation.topics[0], dirty, dirty, dirty] }],
    [{ ...deposit, data: "0x12" }, creation],
    [{ ...deposit, topics: [deposit.topics[0], dirty] }, creation],
  ])
    assert.deepEqual(accountTrades(logs, new Set([factory]), times, (now + 1) * 1000), {
      kind: "error",
      error: { code: "INVALID_TRADE_HISTORY" },
    });
});

function snapshot(height: number, total: number, supply: number, salt = 0, priced = true): FusionCollection {
  const block = header(height, salt),
    ref = { number: String(height), hash: block.hash };
  const leaf = {
    address: child,
    name: "Child",
    depth: 0,
    legs: 1,
    supply: shares(100),
    positions: [
      { kind: "token" as const, address: buyer, quantity: 1n, value: priced ? integer(quote(total - 10)) : undefined },
    ],
  };
  const vault = {
    address: parent,
    name: "Parent",
    depth: 1,
    legs: 1,
    supply: shares(supply),
    positions: [
      { kind: "child" as const, address: child, quantity: shares(100) },
      { kind: "cash" as const, address: factory, quantity: quote(10), value: integer(quote(10)) },
    ],
  };
  const valuation = valueVault(vault, new Map([[child, leaf]]), ref);
  const execution = { kind: "source-chain" as const },
    fetchedAtMs = block.timestamp * 1000;
  const row = projectFusion({
    ...vault,
    symbol: "P",
    creator: buyer,
    block,
    execution,
    fetchedAtMs,
    deploymentId: factory,
    backing: { precise: valuation.total, amount: quote(total), valued: valuation.valued, total: 2 },
  });
  assert.equal(row.extension.kind, "fusion");
  row.extension.factory = factory;
  row.extension.basket = valuation.basket;
  return {
    execution,
    fetchedAtMs,
    rows: [row],
    checkpoint: block,
    enumeration: "complete",
    valuations: new Map([[parent, valuation.total]]),
  };
}

function historyFixture() {
  const marks: TimedMark[] = [];
  const ledger = totals(buy);
  return (collection: FusionCollection) => {
    for (const mark of sampleMarks(collection)) marks.push({ mark, atMs: collection.fetchedAtMs });
    const result = applyBasketHistory(collection, ledger, marks);
    assert.equal(result.kind, "ok");
    const row = assetRowSchema.parse(result.value.rows[0]);
    assert.equal(row.extension.kind, "fusion");
    return { row, history: row.extension.history };
  };
}

test("missing coverage cannot become measured zero volume", () => {
  const collection = snapshot(2, 1000, 100);
  assert.deepEqual(applyBasketHistory(collection, { launches: new Map() }, []), {
    kind: "error",
    error: { code: "COVERAGE_GAP" },
  });
  const projected = applyBasketHistory(collection, { launches: totals(buy).launches }, []);
  assert.equal(projected.kind, "ok");
  assert.equal(projected.value.platformVolume24hUsdc, undefined);
  assert.deepEqual(projected.value.rows[0].volume24h, { status: "unavailable", reason: "upstream-failure" });
});
function amount(o?: BasketHistory["sinceLaunch"] | BasketHistory["return7d"]) {
  return o?.status === "available" ? o.value.amount : undefined;
}
test("funded launch, proportional issuance, child appreciation, withdrawal, missing price and close", () => {
  const observe = historyFixture();
  assert.equal(amount(observe(snapshot(2, 1000, 100)).history?.sinceLaunch), undefined);
  assert.equal(amount(observe(snapshot(3, 1500, 150)).history?.sinceLaunch), "0.0");
  const day2 = observe(snapshot(4, 1575, 150));
  assert.equal(amount(day2.row.returns["24h"]), "5.0");
  assert.equal(amount(day2.history?.sinceLaunch), "5.0");
  assert.equal(amount(day2.history?.return7d), undefined);
  assert.deepEqual(
    day2.history?.points.map((p) => p.navPerShareUsdc),
    ["10.0", "10.0", "10.5"],
  );
  assert.equal(day2.history?.points[0].atMs, now * 1000);
  assert.equal(amount(observe(snapshot(5, 1050, 100)).row.returns["24h"]), "0.0");
  assert.equal(amount(observe(snapshot(6, 1050, 100, 0, false)).history?.sinceLaunch), undefined);
  assert.equal(amount(observe(snapshot(7, 10, 0)).history?.sinceLaunch), undefined);
  assert.equal(amount(observe(snapshot(9, 1050, 100)).history?.return7d), "5.0");
});
test("restoring a fork with a clock behind its canonical event blocks cannot produce a quiet window", () => {
  assert.deepEqual(accountTrades([...seed, ...buy], new Set([factory]), times, now * 1000 - 1), {
    kind: "error",
    error: { code: "CLOCK_REGRESSION" },
  });
});
