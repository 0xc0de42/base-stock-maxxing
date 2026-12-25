import {
  err,
  executionContextSchema,
  type ExecutionContext,
  type NestedCatalogResponse,
} from "@fusion/catalog-contracts";
import { projectDraftExposure } from "../../../../packages/catalog-domain/src/draftExposure";
import type { IndexQuote } from "./types";

/** Supply validated catalog pages for the children and any additional same-block token marks. */
export function draftExposure(quote: IndexQuote, execution: ExecutionContext, pages: readonly NestedCatalogResponse[]) {
  const { binding, rows } = quote;
  const expected = executionContextSchema.safeParse(execution);
  if (
    quote.kind !== "create" ||
    !expected.success ||
    execution.kind !== "fork" ||
    execution.chainId !== binding.chainId ||
    pages.some(
      (page) =>
        JSON.stringify(page.execution) !== JSON.stringify(expected.data) ||
        page.request.factory.toLowerCase() !== binding.factory.toLowerCase(),
    )
  )
    return err({ code: "WRONG_DEPLOYMENT" as const });
  const block = { number: String(binding.block.number), hash: binding.block.hash };
  if (pages.some((page) => page.block.number !== block.number || page.block.hash !== block.hash))
    return err({ code: "STALE_SNAPSHOT" as const });
  const factory = binding.factory.toLowerCase();
  const marks = pages
    .flatMap((page) => page.rows)
    .filter((row) => row.extension.kind === "fusion" && row.extension.factory?.toLowerCase() === factory);
  return projectDraftExposure(
    rows.map((row) => ({
      kind: row.route.kind === "index" ? "child" : "token",
      address: row.token.address,
      quantity: row.amount,
    })),
    marks,
    block,
    factory,
  );
}
