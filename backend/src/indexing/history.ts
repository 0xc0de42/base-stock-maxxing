import { err, ok } from "@fusion/catalog-contracts";
import { applyBasketHistory, type TimedMark } from "../assets/basketPerformance.js";
import type { Ledger } from "../assets/basketTrades.js";
import type { FusionCollection } from "../assets/fusion.js";
import { transaction, type Store } from "./database.js";
import { readMarks } from "./marks.js";
import { address, type Anchor, type Outcome } from "./model.js";
import { snapshot, type Snapshot } from "./registry.js";
import { readVolume } from "./volume.js";

export interface IndexedHistory extends Snapshot {
  ledger: Ledger;
  marks: TimedMark[];
}

// The selection bounds the charts only. Platform volume always includes
// all deposit factories, even for a single-vault page.
export function readHistory(
  store: Store,
  target: Anchor,
  charts?: readonly string[],
): Promise<Outcome<IndexedHistory>> {
  return transaction(store, async (db) => {
    const selected = await snapshot(db, store, target);
    if (selected.kind === "error") return selected;
    const volume = await readVolume(db, store, target.block, selected.value);
    if (volume.kind === "error") return volume;
    const vaults = charts ?? [...volume.value.launches.keys()];
    if (vaults.some((vault) => !address.safeParse(vault).success || !volume.value.launches.has(vault))) {
      return err({ code: "COVERAGE_GAP" });
    }
    const marks = await readMarks(db, store, target.block, vaults);
    if (marks.kind === "error") return marks;
    return ok({ ...selected.value, ledger: volume.value, marks: marks.value });
  });
}

export async function indexedBasketHistory(
  store: Store,
  collection: FusionCollection,
): Promise<Outcome<FusionCollection>> {
  const head = collection.checkpoint;
  if (!head || !Number.isSafeInteger(head.number)) return err({ code: "INVALID_HEAD" });
  const charts = collection.rows.map((row) => row.identity.address.toLowerCase());
  const result = await readHistory(store, { block: BigInt(head.number), hash: head.hash }, charts);
  if (result.kind === "error") return result;
  if (result.value.timestamp !== head.timestamp) return err({ code: "INVALID_HEAD" });
  return applyBasketHistory(collection, result.value.ledger, result.value.marks);
}
