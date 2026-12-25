import {
  decodeNestedResult,
  err,
  nestedActionSchema,
  type NestedAction,
  type NestedSimulation,
  type NestedSimulationError,
  type Result,
} from "@fusion/catalog-contracts";
import { NESTED_REQUEST_TIMEOUT_MS } from "../../config/constants";

/** Bind the wire response to the requested action. The quote builder checks its economics and calldata. */
export async function requestSimulation(
  action: NestedAction,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Result<NestedSimulation, NestedSimulationError>> {
  const parsed = nestedActionSchema.safeParse(action);
  if (!parsed.success) return err({ code: "INVALID_ACTION" });
  const timeout = AbortSignal.timeout(NESTED_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher("/api/v1/nested/simulate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parsed.data),
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return err({ code: response.status === 400 ? "INVALID_ACTION" : "RPC_UNAVAILABLE" });
    return decodeNestedResult(parsed.data, await response.json());
  } catch {
    return err({ code: signal?.aborted ? "CANCELLED" : timeout.aborted ? "TIMEOUT" : "RPC_UNAVAILABLE" });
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
