import test from "node:test";
import assert from "node:assert/strict";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import { scheduler, transactions } from "../../../scripts/demo/batch/graph";
import { batchPortfolios } from "../../../scripts/demo/batch/portfolios";
import { activity } from "../../../scripts/demo/curated/collection";
import { recipes } from "../../../scripts/demo/curated/recipes";
import { indexedSlot } from "../../../scripts/demo/showcase";

const originals = 96;
const width = 8;
const steps = transactions(batchPortfolios(originals, recipes));

function run<T extends { key: string }>(next: (confirmed: ReadonlySet<string>) => T[], confirmed = new Set<string>()) {
  const blocks: T[][] = [];
  for (let block = next(confirmed); block.length; block = next(confirmed)) {
    blocks.push(block);
    for (const step of block) confirmed.add(step.key);
  }
  return blocks;
}
const blocks = run(scheduler(steps, width));

// Written from the baskets alone, so a wrong dependency or lock in the graph can't hide itself.
const children = new Map(["D0001", "D0002"].map((symbol, i) => [symbol, asAddress("0x" + String(i + 1).padStart(40, "0"))]));
const portfolios = [
  ...Array.from({ length: originals }, (_, index) => {
    const { symbol, picks } = indexedSlot(index, originals, children).form;
    const assets = picks.map(pick => stocks.pools.find(pool => asAddress(pool.address) === asAddress(pick.asset))?.symbol ??
      [...children].find(([, address]) => address === pick.asset)?.[0] ?? "clanker");
    return { key: symbol, creator: 2, assets, purchases: ["buy"], sales: [] as string[] };
  }),
  ...recipes.map(row => {
    const { purchases, exit } = activity(row.id);
    return { key: row.key, creator: row.creator, assets: row.picks.map(pick => pick.key),
      purchases: purchases.map(order => order.key), sales: exit ? ["half", "exit"] : [] };
  }),
];
const byKey = new Map(portfolios.map(row => [row.key, row]));
function pools(key: string): string[] {
  const row = byKey.get(key);
  assert(row, "Unknown portfolio " + key);
  return row.assets.flatMap(asset => byKey.has(asset) ? pools(asset) : [asset]);
}

test("the schedule holds every transaction of the 113 portfolios exactly once", () => {
  const expected = [...new Set(portfolios.map(row => row.creator))].flatMap(id => ["creator-" + id, "revoke-" + id]);
  for (const { key, purchases, sales } of portfolios)
    expected.push(key + "-create", ...purchases.flatMap(name => [key + "-" + name + "-approve", key + "-" + name]),
      ...sales.map(name => key + "-" + name));
  assert.equal(portfolios.length, 113);
  assert(!portfolios.some(row => row.assets.includes("clanker")));
  const all = batchPortfolios(originals, recipes);
  assert(!all.some(row => row.locks.includes("clanker")));
  assert.deepEqual(all[2].children, ["D0001", "D0002"]);
  assert.deepEqual(all[2].locks, ["D0001", "NVDAc", "AMDc", "D0002", "AAPLc", "MSFTc"]);
  assert.equal(expected.length, 375);
  assert.deepEqual(blocks.flat().map(step => step.key).sort(), expected.sort());
  assert(blocks.every(block => block.length <= width));
});

test("no transaction runs before everything it depends on is in an earlier block", () => {
  const mined = new Map(blocks.flatMap((block, number) => block.map(step => [step.key, number] as const)));
  const at = (key: string) => {
    const number = mined.get(key);
    assert(number !== undefined, "Never scheduled " + key);
    return number;
  };
  const inOrder = (earlier: string, later: string) => assert(at(earlier) < at(later), later + " doesn't wait for " + earlier);
  for (const { key, creator, assets, purchases, sales } of portfolios) {
    const launch = key + "-create";
    inOrder("creator-" + creator, launch);
    inOrder(launch, "revoke-" + creator);
    for (const asset of assets) if (byKey.has(asset)) inOrder(asset + "-create", launch);
    const chain = [launch, ...purchases.flatMap(name => [key + "-" + name + "-approve", key + "-" + name]),
      ...sales.map(name => key + "-" + name)];
    for (const [i, step] of chain.slice(1).entries()) inOrder(chain[i], step);
  }
});

test("no two transactions in a block trade through the same pool", () => {
  for (const block of blocks) {
    const used = block.flatMap(step => {
      switch (step.kind) {
        case "fund": case "revoke": case "approve": return [];
        case "launch": case "buy": case "sell": return [...new Set(pools(step.portfolio))];
      }
    });
    assert.equal(new Set(used).size, used.length, "Shared pool in " + block.map(step => step.key).join(", "));
  }
});

test("the 113 launches fit in 36 blocks at 8 per block", t => {
  const launches = blocks.filter(block => block.some(step => step.kind === "launch"));
  assert.equal(launches.flat().filter(step => step.kind === "launch").length, 113);
  t.diagnostic(`${blocks.length} blocks, ${launches.length} with launches`);
  assert(launches.length <= 36, launches.length + " blocks hold launches");
});

test("a stopped batch continues with only what is left", () => {
  // The last block was split, so only its first transaction was confirmed.
  const confirmed = new Set([...blocks.slice(0, 20).flat(), blocks[20][0]].map(step => step.key));
  const before = [...confirmed];
  const rest = run(scheduler(steps, width), confirmed).flat().map(step => step.key);
  assert.deepEqual([...before, ...rest].sort(), steps.map(step => step.key).sort());
  assert.deepEqual(scheduler(steps, width)(confirmed), []);
});

test("the longest chain goes first and a shared pool waits", () => {
  const step = (key: string, after: string[] = [], locks: string[] = []) => ({ key, after, locks });
  const jobs = [step("short", [], ["A"]), step("long", [], ["a"]), step("next", ["long"]), step("free", [], ["B"])];
  assert.deepEqual(run(scheduler(jobs, 2)).map(block => block.map(job => job.key)), [["long", "free"], ["short", "next"]]);
});

test("a graph that can't finish is refused before anything is sent", () => {
  const step = (key: string, ...after: string[]) => ({ key, after, locks: [] });
  assert.throws(() => scheduler([step("a", "b"), step("b", "a")], 8), /wait for each other/);
  assert.throws(() => scheduler([step("a", "missing")], 8), /unknown transaction missing/);
  assert.throws(() => scheduler([step("a"), step("a")], 8), /Duplicate transaction key/);
  assert.throws(() => scheduler([step("a")], 0), /Invalid block width/);
});
