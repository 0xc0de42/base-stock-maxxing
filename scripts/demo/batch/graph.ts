import assert from "node:assert/strict";

interface Node {
  /** Unique, and stable across runs, so a resumed batch can match it to its journal. */
  key: string;
  /** Keys that must be confirmed in an earlier block. */
  after: readonly string[];
  /** Pools this transaction trades through. A block uses each pool at most once. */
  locks: readonly string[];
}

/** One transaction of a batch. */
export type Step = Node & (
  | { kind: "fund" | "revoke"; creator: number }
  | { kind: "launch"; portfolio: string }
  | { kind: "approve" | "buy"; portfolio: string; purchase: string }
  | { kind: "sell"; portfolio: string; part: "half" | "exit" }
);

export interface Portfolio {
  key: string;
  /** Demo wallet index. Its launches share one factory allowance. */
  creator: number;
  /** Portfolios this one holds. They must launch first. */
  children: readonly string[];
  locks: readonly string[];
  /** In order. Each purchase waits for the one before it. */
  purchases: readonly { key: string }[];
  /** Sell the first purchase again, in two halves. */
  exit: boolean;
}

const launch = (portfolio: string) => portfolio + "-create";

/** Every transaction the portfolios need, with what each one waits for. */
export function transactions(portfolios: readonly Portfolio[]): Step[] {
  const steps: Step[] = [];
  for (const creator of new Set(portfolios.map(row => row.creator))) {
    const launches = portfolios.filter(row => row.creator === creator).map(row => launch(row.key));
    steps.push({ kind: "fund", key: "creator-" + creator, after: [], locks: [], creator },
      { kind: "revoke", key: "revoke-" + creator, after: launches, locks: [], creator });
  }
  for (const { key: portfolio, creator, children, locks, purchases, exit } of portfolios) {
    let last = launch(portfolio);
    steps.push({ kind: "launch", key: last, after: ["creator-" + creator, ...children.map(launch)], locks, portfolio });
    for (const { key: purchase } of purchases) {
      const key = portfolio + "-" + purchase;
      steps.push({ kind: "approve", key: key + "-approve", after: [last], locks: [], portfolio, purchase },
        { kind: "buy", key, after: [key + "-approve"], locks, portfolio, purchase });
      last = key;
    }
    if (!exit) continue;
    assert(purchases.length > 0, portfolio + " sells shares it never buys");
    for (const part of ["half", "exit"] as const) {
      const key = portfolio + "-" + part;
      steps.push({ kind: "sell", key, after: [last], locks, portfolio, part });
      last = key;
    }
  }
  return steps;
}

/** Length of the longest chain that starts at each node, counting the node itself. */
function chains(nodes: ReadonlyMap<string, Node>) {
  const dependents = new Map<string, string[]>();
  for (const key of nodes.keys()) dependents.set(key, []);
  for (const node of nodes.values()) for (const key of node.after) {
    const list = dependents.get(key);
    assert(list, node.key + " waits for unknown transaction " + key);
    list.push(node.key);
  }
  const lengths = new Map<string, number>();
  const open = new Set<string>();
  function measure(key: string): number {
    const known = lengths.get(key);
    if (known !== undefined) return known;
    assert(!open.has(key), "Transactions wait for each other at " + key);
    open.add(key);
    const length = 1 + Math.max(0, ...(dependents.get(key) ?? []).map(measure));
    open.delete(key);
    lengths.set(key, length);
    return length;
  }
  for (const key of nodes.keys()) measure(key);
  return lengths;
}

/**
 * Picks each block from what is already confirmed, so a stopped batch can continue from its journals.
 * Ready transactions with the longest chain behind them go first. One that shares a pool with an
 * earlier choice waits for a later block. The answer is empty only when everything is confirmed.
 */
export function scheduler<T extends Node>(steps: readonly T[], width: number): (confirmed: ReadonlySet<string>) => T[] {
  assert(Number.isSafeInteger(width) && width > 0, "Invalid block width");
  const nodes = new Map(steps.map(step => [step.key, step]));
  assert.equal(nodes.size, steps.length, "Duplicate transaction key");
  const lengths = chains(nodes);
  const length = (step: T) => lengths.get(step.key) ?? 0;
  const ordered = [...steps].sort((a, b) => length(b) - length(a));
  return confirmed => {
    const block: T[] = [];
    const used = new Set<string>();
    for (const step of ordered) {
      if (block.length === width) break;
      if (confirmed.has(step.key) || !step.after.every(key => confirmed.has(key))) continue;
      const locks = step.locks.map(lock => lock.toLowerCase());
      if (locks.some(lock => used.has(lock))) continue;
      for (const lock of locks) used.add(lock);
      block.push(step);
    }
    return block;
  };
}
