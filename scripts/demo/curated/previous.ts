import assert from "node:assert/strict";
import { z } from "zod";
import { addressSchema, err, ok } from "@fusion/catalog-contracts";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { originalStocks } from "../original-stocks";
import { recovery } from "../showcase";
import { parallel } from "../seed/batches";
import { processRecipe, type Runtime } from "./trades";
import { verifyHistoricalRoutes } from "./routes";

// The previous fresh collection stored the whole definition alongside its
// journal. Only the reviewed 36-recipe definition can be verified here.
const previousDigest = "0x0f3ce68e733134fedccf6306e513d6b5f87cfd2f89763f217ba16e1b386c82a4";
const collection = z.object({
  clanker: z.record(z.string(), addressSchema),
  creators: z.record(z.string(), z.string()),
  activity: z.array(z.unknown()),
  recipes: z.array(z.object({
    id: z.int(), creator: z.int(), key: z.string(), title: z.string(),
    picks: z.array(z.object({ kind: z.enum(["stock", "child", "clanker"]), key: z.string(), bps: z.int() })),
  })).length(36),
  artwork: z.array(z.object({
    kind: z.literal("ok"), value: z.looseObject({ metadataURI: z.string() }),
  })).length(36),
});

export function previousCollection(context: unknown) {
  const parsed = collection.safeParse(context);
  if (!parsed.success || hashValue(parsed.data) !== previousDigest) return err("CURATED_MISMATCH");
  return ok(parsed.data);
}

export async function verifyPreviousCollection(ctx: Runtime, historical: z.infer<typeof collection>, wallets: Address[], width: number) {
  await verifyHistoricalRoutes(ctx, historical.clanker, width);
  const children = new Map<string, Address>();
  const nested = (row: typeof historical.recipes[number]) => row.picks.some(pick => pick.kind === "child");
  // Artwork was persisted in execution order, with children before parents.
  const rows = [...historical.recipes].sort((a, b) => Number(nested(a)) - Number(nested(b)) || a.id - b.id);
  for (const layer of [rows.filter(row => !nested(row)), rows.filter(nested)]) {
    await parallel(layer, width, async row => {
      const picks = row.picks.map(pick => {
        const address = pick.kind === "child" ? children.get(pick.key) : pick.kind === "stock"
          ? originalStocks.find(stock => stock.symbol === pick.key)?.address : historical.clanker[pick.key];
        assert(address, recovery);
        return { address: asAddress(address), weight: String(pick.bps / 100) };
      });
      const { metadataURI } = historical.artwork[rows.indexOf(row)].value;
      const name = "FC " + historical.creators[row.creator] + " · " + row.title;
      const address = await processRecipe(ctx, { ...row, name, symbol: "FC" + row.key }, picks, metadataURI, wallets, false);
      children.set(row.key, address);
    });
  }
  assert.equal(new Set(children.values()).size, rows.length, recovery);
}
