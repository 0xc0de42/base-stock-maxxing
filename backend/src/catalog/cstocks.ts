import { err, none, ok, some, type CatalogRow, type Result, type SourceWarning } from "@fusion/catalog-contracts";
import { selectCStocks } from "./cstockPools";
import snapshot from "./cstocks.json";
import { cStockManifestSchema, issuedAtSnapshot, type CStock } from "./cstockManifest";
import type { Candidate, ProviderPage } from "./providers";
import { BASE_CHAIN_ID } from "../config/constants";

const missing = { status: "unavailable", reason: "not-reported" } as const;

/** Map the issuer snapshot to discovery only. First mint and deployment are different events. */
function candidate(token: CStock): Candidate {
  const row: CatalogRow = {
    identity: { chainId: BASE_CHAIN_ID, address: token.address },
    execution: { kind: "source-chain" },
    name: token.name,
    symbol: token.symbol,
    logoUrl: token.iconUrl ? some(token.iconUrl) : none(),
    provenance: ["stocks"],
    creator: none(),
    launchedAtMs: none(),
    reportedChanges: [],
    price: missing,
    supply: missing,
    supplyValueUsd: missing,
    volume: missing,
    change: missing,
  };
  return { row, launchedAtMs: row.launchedAtMs };
}

export function decodeCStocks(input: unknown): Result<ProviderPage, SourceWarning> {
  const manifest = cStockManifestSchema.safeParse(input);
  if (!manifest.success) return err({ source: "stocks", code: "SOURCE_INVALID_DATA", retryAtMs: none() });
  const { fetchedAt, tokens } = manifest.data;
  return ok({ fetchedAtMs: Date.parse(fetchedAt), rows: tokens.filter(issuedAtSnapshot).map(candidate), next: none() });
}

// The build embeds one immutable source window. The API owns filtering and pagination.
const selection = selectCStocks(snapshot);
const catalog = decodeCStocks(selection.kind === "ok" ? selection.value : null);
export function readCStocks() {
  return catalog;
}
