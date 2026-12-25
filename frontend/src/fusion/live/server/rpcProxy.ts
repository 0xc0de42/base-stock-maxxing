import { err, ok, type Result } from "@fusion/catalog-contracts";
import { matchesResponse, parseReads, type RpcRequest } from "../../../../../packages/fusion-read/src/readRpc";
import {
  createHttpClient,
  type HttpClient,
  type HttpError,
  type ReplySchema,
} from "../../../../../packages/http/src/client";
import { RPC_UPSTREAM_MAX_BYTES } from "../../../config/constants";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { serviceClient } from "../../catalog/service";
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

/** Whether the connection gave up by itself before the route's own time limit. */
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

function upstreamFailure(error: HttpError): UpstreamFailure {
  switch (error.code) {
    case "TIMEOUT":
      return "RPC_TIMEOUT";
    case "NETWORK":
      return transportTimeout(error.cause) ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE";
    case "STATUS":
      if (error.status === 429) return "RPC_CAPACITY";
      return error.status === 408 || error.status === 504 ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE";
    case "CANCELLED":
    case "BODY_TOO_LARGE":
    case "INVALID_BODY":
      return "RPC_UNAVAILABLE";
  }
}

/** Accepts a reply that answers every call of the request, whatever the answers are. */
function replySchema(request: RpcRequest): ReplySchema<unknown> {
  return {
    safeParse: (value) =>
      matchesResponse(request, value)
        ? { success: true, data: value }
        : { success: false, error: new Error("The reply does not match the request") },
  };
}

async function forwardRpc(
  request: RpcRequest,
  browser: AbortSignal,
  config: FrontendEnv,
): Promise<Result<unknown, UpstreamFailure>> {
  // A split deployment reads through the gateway, the local app from its own fork.
  let upstream: { http: HttpClient; url: string };
  if (config.APP_ENV !== undefined) {
    upstream = { http: serviceClient(fetch, () => ok(config)), url: "/api/v1/rpc" };
  } else {
    try {
      await readApplicationConfiguration(config.FUSION_DEPLOYMENT_FILE, config.FUSION_INDEX_DEPLOYMENT_FILE);
    } catch {
      return err("RPC_UNAVAILABLE");
    }
    upstream = { http: createHttpClient({ fetcher: fetch }), url: config.RPC_URL };
  }

  const reply = await upstream.http.read(
    {
      url: upstream.url,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request.body,
      signal: browser,
      timeoutMs: config.RPC_REQUEST_TIMEOUT_MS,
      maxBytes: RPC_UPSTREAM_MAX_BYTES,
      cache: "no-store",
      redirect: "error",
    },
    replySchema(request),
  );
  return reply.kind === "error" ? err(upstreamFailure(reply.error)) : reply;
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
