import { err, type Result } from "@fusion/catalog-contracts";
import { matchesResponse, parseReads, type RpcRequest } from "../../../../../packages/fusion-read/src/readRpc";
import { walletReadOrigin } from "../../../../../packages/fusion-read/src/splitConfig";
import { createHttpClient, type HttpError, type ReplySchema } from "../../../../../packages/http/src/client";
import { RPC_UPSTREAM_MAX_BYTES } from "../../../config/constants";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource } from "../../../config/env";
import { loadApplicationConfiguration } from "./config";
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
  const body = await limitedJson(request, 256 * 1024, publicOrigin);
  return body.kind === "ok" ? parseReads(body.value) : err("INVALID_REQUEST");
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
  if (config.APP_ENV === undefined) {
    const deployment = await loadApplicationConfiguration(config);
    if (deployment.kind === "error") return err("RPC_UNAVAILABLE");
  }

  // A fork read never carries a service token or the browser's session.
  const client = createHttpClient({ fetcher: fetch });
  const read = (timeoutMs: number) =>
    client.read(
      {
        url: config.APP_ENV === undefined ? config.RPC_URL : walletReadOrigin(config),
        method: "POST",
        headers: { "content-type": "application/json" },
        body: request.body,
        signal: browser,
        timeoutMs,
        maxBytes: RPC_UPSTREAM_MAX_BYTES,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      },
      replySchema(request),
    );
  // After a redemption the listener can fence several consecutive receipt
  // reads while the new block is verified. Keep the original deadline.
  const deadline = Date.now() + config.RPC_REQUEST_TIMEOUT_MS;
  let reply = await read(config.RPC_REQUEST_TIMEOUT_MS);
  for (const wait of [250, 750, 1_000, 1_500, 2_000]) {
    if (
      config.APP_ENV !== "dev" ||
      reply.kind === "ok" ||
      reply.error.code !== "STATUS" ||
      reply.error.status !== 503 ||
      browser.aborted ||
      Date.now() + wait >= deadline
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return err("RPC_TIMEOUT");
    if (browser.aborted) return err("RPC_UNAVAILABLE");
    reply = await read(remaining);
  }
  return reply.kind === "error" ? err(upstreamFailure(reply.error)) : reply;
}

/** Answers the browser's read-only RPC requests. The fork listener applies the shared operation budget. */
export function createRpcProxy(settings: FrontendEnvSource = frontendEnv): (request: Request) => Promise<Response> {
  let inFlight = 0;

  return async (request) => {
    const loaded = settings();
    if (loaded.kind === "error") return failure("RPC_UNAVAILABLE");
    const config = loaded.value;
    const parsed = await readRpcRequest(request, config.PUBLIC_APP_ORIGIN);
    if (parsed.kind === "error") return failure(parsed.error);

    if (inFlight >= config.RPC_MAX_IN_FLIGHT) return failure("RPC_CAPACITY");
    inFlight++;
    try {
      const result = await forwardRpc(parsed.value, request.signal, config);
      return result.kind === "error" ? failure(result.error) : jsonResponse(result.value);
    } finally {
      inFlight--;
    }
  };
}
