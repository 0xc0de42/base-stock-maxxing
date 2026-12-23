import { err, ok, type Option, type Result } from "@fusion/catalog-contracts";
import { earliestDeploymentBlock } from "./events";

export type IndexStartError = { code: "INDEX_START_BELOW_DEPLOYMENTS" | "INDEX_START_ABOVE_PIN" };

/** The lowest block the catalog lists, scans and fetches: `CATALOG_INDEX_FROM_BLOCK` when
 * configured, otherwise the earliest Clanker deployment, so no launch history is skipped. */
export function indexStartBlock(configured: Option<number>, pin: number): Result<number, IndexStartError> {
  if (configured.kind === "none") return ok(earliestDeploymentBlock);
  if (configured.value < earliestDeploymentBlock) return err({ code: "INDEX_START_BELOW_DEPLOYMENTS" });
  if (configured.value > pin) return err({ code: "INDEX_START_ABOVE_PIN" });
  return ok(configured.value);
}
