import { err, ok, type Result } from "@fusion/catalog-contracts";
import { matchesResponse, parseReads, type RpcRequest } from "../../../../../packages/fusion-read/src/readRpc";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { serviceFetch } from "../../catalog/service";
import { readApplicationConfiguration } from "./config";
import { jsonResponse, limitedJson } from "./http";

type UpstreamFailure = "RPC_TIMEOUT" | "RPC_UNAVAILABLE" | "RPC_CAPACITY";

const failures = {
  INVALID_REQUEST: { status: 400, message: "Invalid read-only RPC request." },
  RPC_CAPACITY: { status: 429, message: "Read capacity reached. Retry shortly." },
  RPC_UNAVAILABLE: { status: 502, message: "RPC provider temporarily unavailable." },
  RPC_TIMEOUT: { status: 504, message: "RPC provider timed out." },
};

function failure(code: keyof typeof failures): Response {
  const { status, message } = failures[code];
  return jsonResponse({ code, error: message }, status);
}

async function readRpcRequest(request: Request, publicOrigin: string): Promise<Result<RpcRequest, "INVALID_REQUEST">> {
  let body: unknown;
  try {
    body = await limitedJson(request, 256 * 1024, publicOrigin);
  } catch {
    return err("INVALID_REQUEST");
  }
  return parseReads(body);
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

async function forwardRpc(
  request: RpcRequest,
  client: AbortSignal,
  config: FrontendEnv,
): Promise<Result<unknown, UpstreamFailure>> {
  // A split deployment reads through the gateway, the local app from its own fork.
  let send: (options: RequestInit) => Promise<Response>;
  if (config.APP_ENV !== undefined) {
    send = (options) => serviceFetch(fetch, "/api/v1/rpc", options, () => ok(config));
  } else {
    try {
      await readApplicationConfiguration(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
    } catch {
      return err("RPC_UNAVAILABLE");
    }
    send = (options) => fetch(new URL(config.RPC_URL), options);
  }

  const deadline = AbortSignal.timeout(config.RPC_REQUEST_TIMEOUT_MS);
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

/** Answers the browser's read-only RPC requests. Each handler counts its own requests against the configured limits. */
export function createRpcProxy(settings: FrontendEnvSource = frontendEnv): (request: Request) => Promise<Response> {
  let inFlight = 0;
  let windowStart = 0;
  let reads = 0;

  return async (request) => {
    const loaded = settings();
    if (loaded.kind === "error") return failure("RPC_UNAVAILABLE");
    const config = loaded.value;
    const parsed = await readRpcRequest(request, config.PUBLIC_APP_ORIGIN);
    if (parsed.kind === "error") return failure(parsed.error);

    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      reads = 0;
    }
    const count = parsed.value.ids.size;
    if (inFlight >= config.RPC_MAX_IN_FLIGHT || reads + count > config.RPC_READS_PER_MINUTE)
      return failure("RPC_CAPACITY");

    reads += count;
    inFlight++;
    try {
      const result = await forwardRpc(parsed.value, request.signal, config);
      return result.kind === "error" ? failure(result.error) : jsonResponse(result.value);
    } finally {
      inFlight--;
    }
  };
}
