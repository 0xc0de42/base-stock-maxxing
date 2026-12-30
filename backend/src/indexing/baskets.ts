import { err } from "@fusion/catalog-contracts";
import type { FusionCollection } from "../assets/fusion.js";
import type { IndexedContext } from "./features.js";
import type { Outcome } from "./model.js";

export async function indexedBaskets(_ctx: IndexedContext): Promise<Outcome<FusionCollection>> {
  return err({ code: "COVERAGE_GAP" });
}
