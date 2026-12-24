import { ok, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import type { IndexError, IndexResult, RoutePass, RoutePassStore } from "../indexer/contract";

type Block = RoutePass["block"];
type Failure = Exclude<RouteStatus, { status: "ready" }>;
/** `pass` and `fail` are conclusions about one block. */
type Conclusion = { kind: "pass" | "fail"; block: Block };

export interface ApprovedRoutes {
  has(token: string): boolean;
  /** Tokens whose latest conclusive check passed. */
  passing(): string[];
  /** Approved tokens without any conclusive check yet, in list order. */
  unchecked(): string[];
  /** Tokens last checked at another block, longest wait first. */
  outdated(head: Block): string[];
  /** An inconclusive check, such as an RPC failure, keeps the previous conclusion. So does a
   * check of an older block once the current head has one. */
  record(token: string, block: Block, result: Result<unknown, Failure>, head: Block | undefined): void;
}

/** Approved launches stay tradable in the catalog until a newer check fails, across new blocks and
 * backend restarts. Registering a route and reviewing a launch still check the current block, so a
 * pass from an older block can list a token but never trade it. */
export function approvedRoutes(
  tokens: readonly string[],
  passes: readonly RoutePass[],
  store: Pick<RoutePassStore, "save" | "remove">,
  report: (error: IndexError) => void,
): ApprovedRoutes {
  const approved = new Set(tokens.map((token) => token.toLowerCase()));
  // Insertion order is check order.
  const checked = new Map<string, Conclusion>();
  for (const { token, block } of passes) if (approved.has(token)) checked.set(token, { kind: "pass", block });

  function persist(result: IndexResult<void>) {
    if (result.kind === "error") report(result.error);
  }
  return {
    has: (token) => approved.has(token),
    passing: () => [...checked].filter(([, entry]) => entry.kind === "pass").map(([token]) => token),
    unchecked: () => [...approved].filter((token) => !checked.has(token)),
    outdated: (head) => [...checked].filter(([, entry]) => entry.block.hash !== head.hash).map(([token]) => token),
    record(token, { number, hash }, result, head) {
      if (!approved.has(token)) return;
      const previous = checked.get(token);
      if (previous && previous.block.hash === head?.hash && hash !== head.hash) return;
      checked.delete(token);
      if (result.kind === "error" && result.error.status === "retry") {
        if (previous) checked.set(token, previous);
        return;
      }
      const block = { number, hash };
      checked.set(token, { kind: result.kind === "ok" ? "pass" : "fail", block });
      persist(result.kind === "ok" ? store.save({ token, block }) : store.remove(token));
    },
  };
}

/** Saved passes count only while the newest one's block is still on the chain. Every older block is
 * then on it too. A replaced fork starts over. */
export async function savedPasses(
  store: RoutePassStore,
  onChain: (block: Block) => Promise<Result<boolean, Failure>>,
): Promise<IndexResult<RoutePass[]>> {
  const saved = store.all();
  if (saved.kind === "error") return saved;
  const newest = saved.value.at(-1);
  if (!newest) return saved;
  const current = await onChain(newest.block);
  if (current.kind === "ok" && current.value) return saved;
  if (current.kind === "ok") {
    const cleared = store.clear();
    if (cleared.kind === "error") return cleared;
  }
  return ok([]);
}
