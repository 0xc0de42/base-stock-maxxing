import {
  assertNever,
  err,
  executionContextSchema,
  nestedCatalogRequestSchema,
  nestedCatalogResponseSchema,
  none,
  ok,
  some,
  type AssetRow,
  type BasketHistory,
  type BasketSnapshot,
  type BlockReference,
  type ExecutionContext,
  type NestedCatalogRequest,
  type NestedCatalogResponse,
  type Option,
  type Result,
} from "@fusion/catalog-contracts";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { NESTED_REPLY_MAX_BYTES, NESTED_REQUEST_TIMEOUT_MS } from "../../config/constants";

type Scope = { factory: string; execution: ExecutionContext; search: string; limit: number };
export type BasketQuery =
  | { kind: "tokens" }
  | (Scope &
      (
        | { kind: "picker"; draftKey: string; picks: readonly { address: string; weight: string }[] }
        | { kind: "markets"; composition: NestedCatalogRequest["composition"]; block?: BlockReference }
      ));
export type CatalogPage = { request: NestedCatalogRequest; execution: ExecutionContext };
export type CatalogFailure = {
  code: "INVALID_QUERY" | "INVALID_RESPONSE" | "STALE_DRAFT" | "UNAVAILABLE" | "TIMEOUT" | "CANCELLED";
};

export function firstPage(query: BasketQuery): Option<CatalogPage> {
  if (query.kind === "tokens") return none();
  const request = { factory: query.factory, search: query.search, limit: query.limit, offset: 0 };
  return some({
    execution: query.execution,
    request:
      query.kind === "picker"
        ? {
            ...request,
            kind: query.kind,
            composition: "all",
            selected: query.picks.map((p) => p.address),
            draftKey: JSON.stringify([query.draftKey, query.picks.map((p) => [p.address, p.weight])]),
          }
        : {
            ...request,
            kind: query.kind,
            composition: query.composition,
            selected: [],
            draftKey: "markets",
            block: query.block,
          },
  });
}

export function adjacentPage(page: NestedCatalogResponse, direction: "previous" | "next"): Option<CatalogPage> {
  const { request, execution, block } = page;
  const offset = request.offset + (direction === "next" ? request.limit : -request.limit);
  return offset < 0 || offset >= page.total ? none() : some({ request: { ...request, offset, block }, execution });
}

export async function requestCatalogPage(
  page: CatalogPage,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Result<NestedCatalogResponse, CatalogFailure>> {
  const input = nestedCatalogRequestSchema.safeParse(page.request);
  const execution = executionContextSchema.safeParse(page.execution);
  if (!input.success || !execution.success) return err({ code: "INVALID_QUERY" });
  const body = JSON.stringify(input.data);
  const reply = await createHttpClient({ fetcher }).read(
    {
      url: "/api/v1/nested/catalog",
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      timeoutMs: NESTED_REQUEST_TIMEOUT_MS,
      maxBytes: NESTED_REPLY_MAX_BYTES,
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    },
    nestedCatalogResponseSchema,
  );
  if (reply.kind === "error") return err({ code: catalogFailure(reply.error) });
  if (
    JSON.stringify(reply.value.request) !== body ||
    JSON.stringify(reply.value.execution) !== JSON.stringify(execution.data)
  )
    return err({ code: "STALE_DRAFT" });
  return ok(reply.value);
}

function catalogFailure(error: HttpError): CatalogFailure["code"] {
  switch (error.code) {
    case "CANCELLED":
    case "TIMEOUT":
      return error.code;
    case "NETWORK":
      return "UNAVAILABLE";
    case "STATUS":
      return error.status === 409 ? "STALE_DRAFT" : error.status === 400 ? "INVALID_QUERY" : "UNAVAILABLE";
    case "BODY_TOO_LARGE":
    case "INVALID_BODY":
      return "INVALID_RESPONSE";
    default:
      return assertNever(error);
  }
}

type BasketRoute = AssetRow["identity"] & { execution: ExecutionContext; factory: string };
export interface BasketDetail {
  route: BasketRoute;
  composition: BasketSnapshot["composition"] | "unknown";
  backing: Extract<AssetRow["extension"], { kind: "fusion" }>["backing"];
  returns: AssetRow["returns"];
  volume24h: AssetRow["volume24h"];
  history: Option<BasketHistory>;
  snapshot: Option<
    Pick<BasketSnapshot, "block" | "holdings" | "exposure"> & {
      ownership: {
        coverage: NestedCatalogResponse["coverage"];
        parents: Array<BasketSnapshot["parents"][number] & { route: BasketRoute }>;
      };
    }
  >;
}

/** A parent and child must be registered in the same factory. Preserve the owning registry, including legacy ones. */
export function basketDetail(row: AssetRow, coverage: NestedCatalogResponse["coverage"]): Option<BasketDetail> {
  const ext = row.extension;
  if (ext.kind !== "fusion" || !ext.factory) return none();
  const route = { ...row.identity, execution: row.execution, factory: ext.factory };
  const basket = ext.basket;
  const supplied = basket?.supply.kind === "some" && basket.supply.value !== "0";
  return some<BasketDetail>({
    route,
    composition: basket?.composition ?? "unknown",
    backing: ext.backing,
    returns: row.returns,
    volume24h: row.volume24h,
    history: ext.history ? some(ext.history) : none<never>(),
    snapshot: basket
      ? some({
          block: basket.block,
          holdings: basket.holdings,
          exposure: basket.exposure,
          ownership: {
            coverage,
            parents: basket.parents.map((parent) => ({
              ...parent,
              route: { ...route, address: parent.address },
              ownershipPercent: supplied ? parent.ownershipPercent : none<string>(),
            })),
          },
        })
      : none<never>(),
  });
}
