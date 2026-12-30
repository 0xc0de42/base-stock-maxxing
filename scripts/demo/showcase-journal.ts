import { z } from "zod";
import { addressSchema, err, hashSchema, ok, type Result } from "@fusion/catalog-contracts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE } from "../../frontend/src/fusion/index/vaultFees";
import type { IndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import type { Address } from "../../frontend/src/fusion/live/types";
import { asAddress, hashValue } from "../../frontend/src/fusion/live/units";
import { originalStocks } from "./original-stocks";
import { indexedSlot, showcase } from "./showcase";

// The original serialized scenario is part of the signed run's identity.
// Recognize its exact fingerprint without keeping retired assets in seed data.
export const previousShowcase = "indexed-showcase-v2";
const previousDigest = "0xb254e47efbec72bc9418df1007936cbe5e07dc3e7e37f141724859fc4efc678c";
const previous = z.object({
  version: z.literal(previousShowcase),
  ax1: z.object({ token: addressSchema }),
  baskets: z.array(z.object({ name: z.string(), picks: z.array(z.tuple([z.string(), z.string()])) })).length(3),
});
const savedRun = z.object({
  identity: hashSchema, block: z.int().nonnegative(), hash: hashSchema, scenario: z.unknown(),
  fees: z.unknown(), purchase: z.unknown(), manifest: z.unknown(), creatorAddress: addressSchema, traderAddress: addressSchema,
});
interface Context {
  manifest: IndexDeployment;
  history: number;
  creatorAddress: string;
  traderAddress: string;
  imageCatalog?: string;
}
type VerifiedRun = { block: number; hash: string } & (
  | { kind: "current" }
  | { kind: "historical"; scenario: z.infer<typeof previous> }
);

export function reviewShowcase(version: unknown, saved: unknown, context: Context):
  Result<VerifiedRun, "SHOWCASE_MISMATCH"> {
  const parsed = savedRun.safeParse(saved);
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS);
  if (!parsed.success || fees.kind === "error") return err("SHOWCASE_MISMATCH");
  const run = parsed.data;
  const terms = { scenario: run.scenario, fees: fees.value, purchase: VAULT_FIRST_PURCHASE,
    manifest: context.manifest, creatorAddress: context.creatorAddress, traderAddress: context.traderAddress };
  const { block, hash, identity, ...recorded } = run;
  if (hashValue(recorded) !== hashValue(terms) ||
      identity !== hashValue({ ...context, ...terms, stocks: originalStocks })) return err("SHOWCASE_MISMATCH");
  const digest = hashValue(run.scenario);
  if (version === showcase.version && digest === hashValue(showcase)) return ok({ kind: "current", block, hash });
  const historical = previous.safeParse(run.scenario);
  if (version !== previousShowcase || !historical.success || digest !== previousDigest) return err("SHOWCASE_MISMATCH");
  return ok({ kind: "historical", block, hash, scenario: historical.data });
}

/** Read-only. The v2 name and constituent come only from the verified run. */
export function recordedSlot(run: VerifiedRun, index: number, history: number, children: ReadonlyMap<string, Address>) {
  const slot = indexedSlot(index, history, children);
  if (run.kind === "historical" && index === 1) {
    const basket = run.scenario.baskets[index];
    slot.form.name = basket.name;
    slot.form.picks = basket.picks.map(([symbol, weight]) => ({
      asset: asAddress(originalStocks.find(stock => stock.symbol === symbol)?.address ?? run.scenario.ax1.token), weight,
    }));
  }
  return slot;
}

const completed = z.object({
  complete: z.literal(true), block: z.int().nonnegative(), blockHash: hashSchema,
  creation: hashSchema, deposit: hashSchema, vault: addressSchema, symbol: z.string(),
});

/** Existing v2 originals are evidence only. A missing record is never a request
 * to mint another original under the new recipe. */
export async function verifyPreviousPopulation(
  run: Extract<VerifiedRun, { kind: "historical" }>, history: number, live: number,
  read: (file: string) => unknown,
  canonical: (number: number, hash: string) => Promise<boolean>,
  verify: (slot: ReturnType<typeof indexedSlot>, record: unknown) => Promise<Address>,
): Promise<Result<void, "SHOWCASE_INCOMPLETE" | "SHOWCASE_MISMATCH">> {
  if (!Number.isSafeInteger(live) || live < 0) return err("SHOWCASE_MISMATCH");
  const children = new Map<string, Address>();
  const receipts = new Set<string>();
  for (let index = 0; index < history + live; index++) {
    const slot = recordedSlot(run, index, history, children);
    const saved = read(slot.form.symbol + ".json");
    const parsed = completed.safeParse(saved);
    if (!parsed.success) return err("SHOWCASE_INCOMPLETE");
    const row = parsed.data;
    if (row.symbol !== slot.form.symbol || !await canonical(row.block, row.blockHash)) return err("SHOWCASE_MISMATCH");
    receipts.add(row.creation);
    receipts.add(row.deposit);
    if (receipts.size !== 2 * (index + 1)) return err("SHOWCASE_MISMATCH");
    const address = await verify(slot, saved);
    if (address !== row.vault) return err("SHOWCASE_MISMATCH");
    if (index < 2) children.set(slot.form.symbol, address);
  }
  return ok(undefined);
}
