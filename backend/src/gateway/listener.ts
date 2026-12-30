import { stageApproval } from "./approval";
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { matchesResponse, type RpcRequest } from "../../../packages/fusion-read/src/readRpc";
import { BLOCK_EXPLORER_ORIGIN, CATALOG_UPSTREAM, RPC_UPSTREAM } from "../config/constants";
import type { GatewayEnv } from "../config/env";
import type { Logger } from "../config/logger";
import { serviceAuth } from "../http/auth";
import { gatewayCall } from "./rpc";
import { parseJson } from "../decode";
import { readBounded } from "../http/body";
import { JSON_NO_STORE, send, sendEmpty, sendFailure, sendJson } from "../http/reply";

const getRoutes = new Set(["/api/v1/assets", "/api/v1/health", "/api/v1/runtime"]);
const postRoutes = new Set([
  "/api/v1/load",
  "/api/v1/assets/trending",
  "/api/v1/assets/route-check",
  "/api/v1/nested/catalog",
  "/api/v1/nested/simulate",
  "/api/v1/identity",
  "/api/v1/rpc",
]);

// Lets the hosted block explorer read the wallet RPC from a browser. Browser
// access only: the method allowlist and rate limits apply to every caller.
const walletCors = {
  "access-control-allow-origin": BLOCK_EXPLORER_ORIGIN,
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "7200",
};

const RPC_BODY_LIMIT = 262_144;
const SERVICE_BODY_LIMIT = 5_242_880;
const UPSTREAM_BODY_LIMIT = 8_000_000;

const REPLY_HEADERS: OutgoingHttpHeaders = { ...JSON_NO_STORE, "x-content-type-options": "nosniff" };
const REJECTED = { code: "GATEWAY_REJECTED" };

export function gatewayListener(
  config: GatewayEnv,
  role: "wallet" | "service",
  logger: Logger,
  transport: typeof fetch = fetch,
) {
  const wallet = role === "wallet";
  const replyHeaders = wallet ? { ...REPLY_HEADERS, ...walletCors } : REPLY_HEADERS;
  const authorized = serviceAuth(config, logger);
  let inFlight = 0;
  let reset = Date.now() + 60000;
  let remaining = 2400;
  const clients = new Map<string, number>();
  function admit(req: IncomingMessage, cost: number) {
    if (Date.now() >= reset) {
      reset = Date.now() + 60000;
      remaining = 2400;
      clients.clear();
    }
    const key = req.socket.remoteAddress ?? "unknown";
    const count = (clients.get(key) ?? 0) + cost;
    if (cost > remaining || count > (wallet ? 600 : 2400)) return false;
    remaining -= cost;
    clients.set(key, count);
    return true;
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number) => sendJson(res, status, REJECTED, replyHeaders);
    // Preflights never reach the node, so they do not spend the RPC budget.
    if (wallet && req.method === "OPTIONS" && req.url === "/") return sendEmpty(res, 204, walletCors);
    if (inFlight >= 12 || !admit(req, 1)) return fail(429);
    inFlight++;
    try {
      if (!wallet && !(await authorized(req.headers.authorization))) return fail(401);
      if (!req.url?.startsWith("/") || req.url.startsWith("//")) return fail(400);
      const url = URL.parse(req.url, "http://gateway");
      if (!url || url.origin !== "http://gateway") return fail(400);
      const path = url.pathname;
      const post = req.method === "POST";
      const removal = /^\/api\/v1\/approval-removal\/(0x[0-9a-f]{64})$/.exec(path);
      if (!wallet && config.APP_ENV === "stage" && req.method === "GET" && removal && !url.search) {
        const ready = await transport(CATALOG_UPSTREAM + "/api/v1/runtime", {
          signal: AbortSignal.timeout(8000),
          redirect: "error",
        });
        if (!ready.ok) return fail(503);
        const result = await stageApproval(removal[1], config.STAGE_APPROVAL_REMOVAL, await ready.json());
        if (result.kind === "error") return fail(result.error === "NO_EVIDENCE" ? 404 : 409);
        return sendJson(res, 200, result.value, replyHeaders);
      }
      if (wallet) {
        if (!post || path !== "/" || url.search) return fail(404);
      } else if (
        !(post
          ? postRoutes.has(path)
          : req.method === "GET" && (getRoutes.has(path) || /^\/api\/v1\/identity\/[0-9a-f]{64}$/.test(path)))
      )
        return fail(404);

      const rpc = wallet || path === "/api/v1/rpc";
      const headers = new Headers({ accept: "application/json" });
      let body: string | undefined;
      let call: RpcRequest | undefined;
      if (post) {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") return fail(415);
        headers.set("content-type", "application/json");
        const received = await readBounded(req, rpc ? RPC_BODY_LIMIT : SERVICE_BODY_LIMIT);
        if (received.kind === "error") return fail(413);
        body = received.value.toString("utf8");
        if (rpc) {
          const input = parseJson(body);
          if (input.kind === "none") return fail(400);
          const parsed = gatewayCall(input.value, wallet);
          if (parsed.kind === "error") return fail(400);
          call = parsed.value;
          if (!admit(req, call.ids.size - 1)) return fail(429);
          body = call.body;
        } else if (path === "/api/v1/identity") {
          if (req.headers.origin !== config.PUBLIC_APP_ORIGIN) return fail(403);
          headers.set("origin", config.PUBLIC_APP_ORIGIN);
        }
      }

      const signal = AbortSignal.timeout(rpc ? 25000 : 45000);
      if (rpc) {
        const ready = await transport(CATALOG_UPSTREAM + "/api/v1/runtime", { signal, redirect: "error" });
        await ready.body?.cancel();
        if (!ready.ok) return fail(503);
      }
      const response = await transport(rpc ? RPC_UPSTREAM : CATALOG_UPSTREAM + path + url.search, {
        method: req.method,
        headers,
        body,
        signal,
        redirect: "error",
      });
      if (!response.body || (rpc && !response.ok)) return fail(502);
      const upstream = await readBounded(response.body, UPSTREAM_BODY_LIMIT);
      if (upstream.kind === "error") return fail(502);
      const text = upstream.value.toString("utf8");
      if (call) {
        const reply: unknown = JSON.parse(text);
        if (!matchesResponse(call, reply)) return fail(502);
      }
      return send(res, response.status, text, replyHeaders);
    } finally {
      inFlight--;
    }
  }

  const server = createServer((req, res) => {
    serve(req, res).catch((error: unknown) => {
      logger.warn("gateway.upstream", { name: error instanceof Error ? error.name : "unknown" });
      sendFailure(res, 502, REJECTED, replyHeaders);
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}
