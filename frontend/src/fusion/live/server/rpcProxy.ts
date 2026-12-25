import { serviceFetch } from "../../catalog/service";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { configuredRpc, loadApplicationDeployment } from "./config";
import { limitedJson } from "./http";

import { matchesResponse, parseReads, type RpcRequest } from "../../../../../packages/fusion-read/src/readRpc";
type UpstreamFailure = "RPC_TIMEOUT" | "RPC_UNAVAILABLE" | "RPC_CAPACITY";
export async function readRpcRequest(request: Request): Promise<Result<RpcRequest, "INVALID_REQUEST">> {
  let body: unknown;
  try {
    body = await limitedJson(request, 256 * 1024);
  } catch {
    return err("INVALID_REQUEST");
  }
  return parseReads(body);
}

function timeoutMs(): number {
  const value = Number(process.env.RPC_REQUEST_TIMEOUT_MS);
  return value;
}

function transportTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("name" in error && error.name === "TimeoutError") return true;
  const cause = "cause" in error && error.cause && typeof error.cause === "object" ? error.cause : error;
  const code = "code" in cause ? cause.code : undefined;
  return (
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT"
  );
}

export async function forwardRpc(request: RpcRequest, client: AbortSignal): Promise<Result<unknown, UpstreamFailure>> {
  // A split deployment reads through the gateway, the local app from its own fork.
  let send: (options: RequestInit) => Promise<Response>;
  try {
    if (process.env.APP_ENV !== undefined) {
      send = (options) => serviceFetch(fetch, "/api/v1/rpc", options);
    } else {
      await loadApplicationDeployment();
      const url = new URL(configuredRpc());
      send = (options) => fetch(url, options);
    }
  } catch {
    return err("RPC_UNAVAILABLE");
  }

  const deadline = AbortSignal.timeout(timeoutMs());
  try {
    const response = await send({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request.body,
      signal: AbortSignal.any([client, deadline]),
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return err("RPC_CAPACITY");
      if (response.status === 408 || response.status === 504) return err("RPC_TIMEOUT");
      return err("RPC_UNAVAILABLE");
    }
    const body: unknown = await response.json();
    return matchesResponse(request, body) ? ok(body) : err("RPC_UNAVAILABLE");
  } catch (error) {
    return err(deadline.aborted || transportTimeout(error) ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE");
  }
}
