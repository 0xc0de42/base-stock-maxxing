import {
  assertNever,
  decodeNestedResult,
  err,
  nestedActionSchema,
  type NestedAction,
  type NestedSimulation,
  type NestedSimulationError,
  type Result,
} from "@fusion/catalog-contracts";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { NESTED_REPLY_MAX_BYTES, NESTED_REQUEST_TIMEOUT_MS } from "../../config/constants";

/** Bind the wire response to the requested action. The quote builder checks its economics and calldata. */
export async function requestSimulation(
  action: NestedAction,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Result<NestedSimulation, NestedSimulationError>> {
  const parsed = nestedActionSchema.safeParse(action);
  if (!parsed.success) return err({ code: "INVALID_ACTION" });
  const reply = await createHttpClient({ fetcher }).read(
    {
      url: "/api/v1/nested/simulate",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parsed.data),
      timeoutMs: NESTED_REQUEST_TIMEOUT_MS,
      maxBytes: NESTED_REPLY_MAX_BYTES,
      signal,
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
    },
    // The decoder has a result for every JSON value: what doesn't prove the action is `INCOMPLETE`.
    { safeParse: (value) => ({ success: true, data: decodeNestedResult(parsed.data, value) }) },
  );
  return reply.kind === "ok" ? reply.value : err({ code: simulationFailure(reply.error) });
}

function simulationFailure(error: HttpError): NestedSimulationError["code"] {
  switch (error.code) {
    case "CANCELLED":
    case "TIMEOUT":
      return error.code;
    case "STATUS":
      return error.status === 400 ? "INVALID_ACTION" : "RPC_UNAVAILABLE";
    case "NETWORK":
    case "BODY_TOO_LARGE":
    case "INVALID_BODY":
      return "RPC_UNAVAILABLE";
    default:
      return assertNever(error);
  }
}

/** Only for unsigned reviews. Pending operations use the transaction journal. */
export const simulationReasons = {
  INVALID_ACTION: "The requested basket trade is invalid. Check the quantities and limits.",
  WRONG_FORK: "The quote service is connected to a different fork. Check the deployment before reviewing again.",
  WRONG_FACTORY: "The quote service could not verify this basket's factory.",
  STALE_HASH: "The fork changed during review. Request a fresh quote.",
  UNSUPPORTED: "This node cannot verify the order of shared-pool trades.",
  INCOMPLETE: "The simulation did not establish all amounts and fees. Request a fresh quote.",
  INSUFFICIENT_FUNDS: "The wallet has insufficient funds for the requested trade. Check its balance and amount.",
  REVERTED: "The simulated trade reverted. Review liquidity and trade limits.",
  TIMEOUT: "The basket simulation timed out. Request a fresh quote.",
  BUSY: "The quote service is busy. Request a fresh quote shortly.",
  CANCELLED: "The basket simulation was cancelled.",
  RESPONSE_LIMIT: "The trade exceeds the simulation response limit.",
  RPC_UNAVAILABLE: "The basket simulation service is unavailable. Try reviewing again shortly.",
  GAS_LIMIT: "The trade exceeds the simulation gas limit.",
} satisfies Record<NestedSimulationError["code"], string>;
