import { z } from "zod";
import { addressSchema, err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { normalizePicks } from "../../../frontend/src/fusion/index/client";
import { demoPortfolio } from "../../../frontend/src/fusion/live/demoPopulation";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { indexedSlot, showcase } from "../showcase";
import { activity, collection, identity } from "../curated/collection";
import { recipes } from "../curated/recipes";
import type { Naming } from "./naming";
import { namedSlot } from "./slots";
import type { CuratedOperation, CuratedSource, OriginalSource } from "./manifest";

type Release = Extract<Naming, { kind: "release" }>;
export type SourceError = "INVALID_BATCH_SERIAL" | "BATCH_EVIDENCE_INVALID";

/** The population file name of an original slot (`<symbol>.json`), as the seed runner writes it. */
export function originalSymbol(naming: Release, index: number): Result<string, "INVALID_BATCH_SERIAL"> {
  const named = namedSlot(naming, index, demoPortfolio(index, naming.originals));
  return named.kind === "error" ? named : ok(named.value.form.symbol);
}

const vaultOf = z.looseObject({ vault: addressSchema });

/**
 * Original slots with their planned identity. The showcase parent's planned weights reference
 * this batch's first two vaults, so they are resolved only when those records exist.
 */
export function originalSources(naming: Release, records: ReadonlyMap<string, unknown>): Result<OriginalSource[], SourceError> {
  const count = naming.originals;
  const children = new Map<string, Address>();
  for (let i = 0; i < count; i++) {
    const symbol = originalSymbol(naming, i);
    if (symbol.kind === "error") return symbol;
    const row = vaultOf.safeParse(records.get(symbol.value));
    if (row.success) children.set(demoPortfolio(i, count).form.symbol, asAddress(row.data.vault));
  }
  const sources: OriginalSource[] = [];
  for (let i = 0; i < count; i++) {
    const basket = showcase.baskets[i];
    const resolvable = !basket || basket.picks.every(([symbol]) => !/^D\d{4}$/.test(symbol) || children.has(symbol));
    const fresh = demoPortfolio(i, count);
    const planned = namedSlot(naming, i, resolvable ? indexedSlot(i, count, children)
      : { ...fresh, form: { ...fresh.form, name: basket?.name ?? fresh.form.name } });
    if (planned.kind === "error") return planned;
    const { form } = planned.value;
    const record = records.get(form.symbol);
    let targets: OriginalSource["targets"] = none();
    if (resolvable) {
      const picks = normalizePicks(form.picks.map(p => ({ address: p.asset, weight: p.weight })));
      if (picks.kind === "error") return err("BATCH_EVIDENCE_INVALID");
      targets = some(new Map(picks.value.map(pick => [pick.address.toLowerCase(), Number(pick.weight)])));
    }
    sources.push({
      serial: i + 1, symbol: form.symbol, name: form.name,
      record: record === undefined ? none() : some(record),
      targets,
    });
  }
  return ok(sources);
}

const operation = z.discriminatedUnion("state", [
  z.looseObject({ state: z.literal("intent"), kind: z.string(), amount: z.string().regex(/^\d+$/) }),
  z.looseObject({ state: z.enum(["sent", "confirmed"]), kind: z.string(), amount: z.string().regex(/^\d+$/), hash: z.string() }),
]);
const run = z.looseObject({ operations: z.record(z.string(), operation) });
const report = z.array(z.looseObject({ symbol: z.string() }));

/**
 * Curated recipes in serial order with their scheduled operations
 * (`<KEY>-create`, the purchases, and `-half`/`-exit` sales), the curated run journal and report.
 */
export function curatedSources(naming: Release, runFile: Option<unknown>, reportFile: Option<unknown>):
  Result<CuratedSource[], SourceError> {
  const rows = collection(recipes);
  if (rows.kind === "error") return err("BATCH_EVIDENCE_INVALID");
  const parsedRun = runFile.kind === "some" ? run.safeParse(runFile.value) : undefined;
  const parsedReport = reportFile.kind === "some" ? report.safeParse(reportFile.value) : undefined;
  if (parsedRun?.success === false || parsedReport?.success === false) return err("BATCH_EVIDENCE_INVALID");
  const operations: Option<Record<string, CuratedOperation>> = parsedRun ? some(parsedRun.data.operations) : none();
  return ok([...rows.value].sort((a, b) => a.id - b.id).map(row => {
    const { name, symbol } = identity(row, naming);
    const schedule = activity(row.id);
    const steps = ["create", ...schedule.purchases.map(p => p.key), ...(schedule.exit ? ["half", "exit"] : [])]
      .map(step => row.key + "-" + step);
    const found = parsedReport?.data.find(entry => entry.symbol === symbol);
    return { serial: naming.originals + row.id, symbol, name, steps, operations,
      report: found === undefined ? none() : some(found) };
  }));
}
