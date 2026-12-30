import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { basketPerformance, type Mark, type PerformanceSample } from "../../../backend/src/assets/basketPerformance.js";
import { mergeMarks } from "../../../backend/src/indexing/marks.js";
import { matchesBasket, type Canonical } from "./canonical.mjs";
import { mark, type Checked, type Handoff, type Header, type Window } from "./model.mjs";

export type Series = Map<string, PerformanceSample[]>;
export interface Changes {
  inserted: number;
  improved: number;
  retainedComplete: number;
  unchanged: number;
}

function append(series: Series, entry: Mark, head: Header) {
  const points = series.get(entry.address) ?? [];
  const {
    basket: { block, supply },
    backing,
  } = entry;
  points.push({ mark: { basket: { block, supply }, backing }, atMs: head.timestamp * 1000 });
  series.set(entry.address, points);
}

// Read the inactive scope directly. The runtime readMarks() deliberately joins
// only a published generation. No publication is allowed during this audit.
async function read(
  db: PoolClient,
  scope: string,
  head: Header,
  vaults: string[],
): Promise<Checked<Map<string, Mark>>> {
  const result = await db.query(
    `SELECT vault AS address,factory,basket,method,
       CASE WHEN complete THEN jsonb_build_object('kind','some','value',
          jsonb_build_object('n',numerator::text,'d',denominator::text))
       ELSE '{"kind":"none"}'::jsonb END AS backing
     FROM fusion_app.valuation_mark
     WHERE scope_id=$1 AND block_number=$2 AND block_hash=$3 AND block_timestamp=$4 AND vault=ANY($5::text[])`,
    [scope, head.number, head.hash, head.timestamp, vaults],
  );
  const rows = z.array(mark).safeParse(result.rows);
  if (!rows.success) return err({ code: "READBACK_MISMATCH", height: head.number });
  return ok(new Map(rows.data.map((m) => [m.address, m])));
}

export async function reconcile(
  db: PoolClient,
  config: Handoff,
  chain: Canonical,
  window: Window,
  expected: Series,
  actual: Series,
  changes: Changes,
): Promise<Checked<void>> {
  const { head, marks } = window;
  const height = head.number;
  if (![head, ...window.blocks].every((b) => isDeepStrictEqual(chain.headers.get(b.number), b)))
    return err({ code: "CHECKPOINT_MISMATCH", height });
  if (!marks.length) return ok(undefined);
  const vaults = marks.map((m) => m.address);
  const existing = await read(db, config.scopeId, head, vaults);
  if (existing.kind === "error") return existing;
  const delta: Mark[] = [];
  const selected = new Map<string, Mark>();
  for (const entry of marks) {
    const vault = entry.address;
    if (!matchesBasket(chain, entry, height)) return err({ code: "INVALID_BASKET", height, vault });
    const prior = existing.value.get(vault);
    let effective: Mark = entry;
    if (!prior) {
      changes.inserted++;
      delta.push(entry);
    } else if (isDeepStrictEqual(prior, entry)) {
      changes.unchanged++;
    } else if (!matchesBasket(chain, prior, height) || prior.backing.kind === entry.backing.kind) {
      return err({ code: "OBSERVATION_CONFLICT", height, vault });
    } else if (prior.backing.kind === "some") {
      changes.retainedComplete++;
      effective = prior;
    } else {
      changes.improved++;
      delta.push(entry);
    }
    selected.set(vault, effective);
    append(expected, effective, head);
  }
  if (delta.length) {
    const result = await mergeMarks(db, config, head, delta);
    if (result.kind === "error") return err({ code: "OBSERVATION_CONFLICT", height });
  }
  const stored = await read(db, config.scopeId, head, vaults);
  if (stored.kind === "error") return stored;
  if (!isDeepStrictEqual(stored.value, selected)) return err({ code: "READBACK_MISMATCH", height });
  for (const entry of stored.value.values()) append(actual, entry, head);
  return ok(undefined);
}

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function audit(chain: Canonical, head: Header, series: Series, fetchedAtMs: number) {
  return Array.from(chain.vaults, ([vault, { binding }]) => {
    const points = series.get(vault) ?? [];
    const first = points[0];
    const last = points.at(-1);
    const primary =
      last?.mark.basket.block.hash === head.hash && last.mark.backing.kind === "some"
        ? some({
            source: "fusion" as const,
            measuredAtMs: some(last.atMs),
            fetchedAtMs,
            block: some(last.mark.basket.block),
            derivation: { kind: "reported" as const },
          })
        : none<never>();
    const projection = basketPerformance(
      points,
      {
        block: binding.launch_block,
        isolated: binding.isolated,
        supply: binding.initial_shares,
      },
      head,
      primary,
    );
    const { returns, return7d, sinceLaunch } = projection;
    const summary = (r: typeof sinceLaunch | typeof return7d) => (r.status === "available" ? r.value.amount : r);
    return {
      vault,
      marks: points.length,
      first: first ? some(first.mark.basket.block) : none(),
      partial: points.filter((p) => p.mark.backing.kind === "none").length,
      unsampledBlocks: head.number - binding.launch_block + 1 - points.length,
      observationsSha256: digest(points),
      chartPoints: projection.points.length,
      chartSha256: digest(projection.points),
      returns: {
        "1h": summary(returns["1h"]),
        "4h": summary(returns["4h"]),
        "12h": summary(returns["12h"]),
        "24h": summary(returns["24h"]),
        "7d": summary(return7d),
        sinceLaunch: summary(sinceLaunch),
      },
    };
  }).sort((a, b) => a.vault.localeCompare(b.vault));
}
