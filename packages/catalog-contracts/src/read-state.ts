import type { CatalogError, CatalogQuery, CatalogSnapshot } from "./catalog.js";
import type { ContractValidationError } from "./decode.js";
import type { Result } from "./result.js";
export type CatalogReadError = CatalogError | ContractValidationError |
  { code: "NETWORK_ERROR" } | { code: "CANCELLED" };
export type CatalogReadState =
  | { status: "loading" }
  | { status: "empty"; snapshot: CatalogSnapshot }
  | { status: "ready"; snapshot: CatalogSnapshot }
  | { status: "partial"; snapshot: CatalogSnapshot }
  | { status: "cached"; snapshot: CatalogSnapshot }
  | { status: "refreshing"; snapshot: CatalogSnapshot }
  | { status: "failed"; error: CatalogReadError }
  | { status: "refresh-failed"; snapshot: CatalogSnapshot; error: CatalogReadError };
export interface CatalogClient {
  read(query: CatalogQuery, signal: AbortSignal): Promise<Result<CatalogSnapshot, CatalogReadError>>;
}
export interface CatalogHookValue {
  state: CatalogReadState;
  refresh(): void;
  loadNextPage(): void;
}
/** Interface for the future React adapter; this package has no React dependency. */
export type UseCatalog = (query: CatalogQuery) => CatalogHookValue;
export function catalogSettledState(snapshot: CatalogSnapshot): CatalogReadState {
  if (snapshot.page.freshness.status === "cached") return { status: "cached", snapshot };
  if (snapshot.page.coverage === "partial") return { status: "partial", snapshot };
  return { status: snapshot.page.rows.length === 0 ? "empty" : "ready", snapshot };
}
