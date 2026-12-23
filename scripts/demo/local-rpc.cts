import http = require("node:http");
import { setTimeout as delay } from "node:timers/promises";

const maxQueued = 128;
const maxBodyBytes = 1024 * 1024;
const queueTimeoutMs = 30_000;
const upstreamTimeoutMs = 60_000;

export interface QueuePolicy {
  postWriteDelayMs: number;
  readConcurrency: number;
}

type Access = "pinned" | "exclusive" | "submission";
const height = (v: unknown) => typeof v === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(v);
const hash = (v: unknown) => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
function blockReference(v: unknown): boolean {
  if (height(v)) return true;
  if (!v || typeof v !== "object") return false;
  if ("blockHash" in v) return hash(v.blockHash) && !("blockNumber" in v);
  return "blockNumber" in v && height(v.blockNumber);
}

function access(call: unknown): Access {
  if (!call || typeof call !== "object" || !("method" in call)) return "exclusive";
  if (call.method === "eth_sendTransaction" || call.method === "eth_sendRawTransaction") return "submission";
  if (!("params" in call) || !Array.isArray(call.params)) return "exclusive";
  const args: unknown[] = call.params;
  switch (call.method) {
    case "eth_call":
    case "eth_getCode":
    case "eth_getBalance":
    case "eth_getTransactionCount":
      return blockReference(args[1]) ? "pinned" : "exclusive";
    case "eth_getStorageAt":
    case "eth_getProof":
      return blockReference(args[2]) ? "pinned" : "exclusive";
    case "eth_getLogs": {
      const filter = args[0];
      if (!filter || typeof filter !== "object") return "exclusive";
      if ("blockHash" in filter) {
        return hash(filter.blockHash) && !("fromBlock" in filter) && !("toBlock" in filter) ? "pinned" : "exclusive";
      }
      return "fromBlock" in filter && "toBlock" in filter && height(filter.fromBlock) && height(filter.toBlock)
        ? "pinned" : "exclusive";
    }
    case "eth_getBlockByNumber":
      return height(args[0]) ? "pinned" : "exclusive";
    case "eth_getBlockByHash":
      return hash(args[0]) ? "pinned" : "exclusive";
    default:
      return "exclusive";
  }
}

// Never split a batch. Any submission applies one hold to the entire POST.
function classify(body: Buffer): Access {
  try {
    const payload: unknown = JSON.parse(body.toString("utf8"));
    if (!Array.isArray(payload)) return access(payload);
    const modes = payload.map(access);
    if (modes.includes("submission")) return "submission";
    return modes.length && modes.every(mode => mode === "pinned") ? "pinned" : "exclusive";
  } catch {
    // Anvil owns JSON-RPC errors, including malformed inputs.
    return "exclusive";
  }
}

function fail(response: http.ServerResponse, status: number, message: string): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "text/plain", connection: "close" });
  response.end(message);
}

function forward(port: number, body: Buffer, response: http.ServerResponse): Promise<void> {
  return new Promise(resolve => {
    const signal = AbortSignal.timeout(upstreamTimeoutMs);
    const upstream = http.request({
      host: "127.0.0.1", port, path: "/", method: "POST", agent: false, signal,
      headers: { "content-type": "application/json", "content-length": body.length },
    });
    function failed() {
      if (signal.aborted) fail(response, 504, "Local Anvil request timed out");
      else fail(response, 502, "Local Anvil request failed");
      resolve();
    }
    upstream.on("error", failed);
    upstream.on("response", reply => {
      reply.on("error", failed);
      reply.on("end", resolve);
      const status = reply.statusCode;
      if (!status || (status >= 300 && status < 400)) {
        reply.destroy();
        failed();
        return;
      }
      // A disconnected wallet cannot cancel an already submitted transaction.
      // Drain the entire reply before allowing another request through.
      if (response.destroyed) {
        reply.resume();
        return;
      }
      response.once("close", () => reply.resume());
      response.writeHead(status, { "content-type": reply.headers["content-type"] ?? "application/json" });
      reply.pipe(response);
    });
    upstream.end(body);
  });
}

interface Pending {
  response: http.ServerResponse;
  timer: NodeJS.Timeout;
  request?: { body: Buffer; mode: Access };
}

export function createLocalRpcServer(internalPort: number, policy: QueuePolicy): http.Server {
  const queue: Pending[] = [];
  let active = 0;
  let exclusive = false;

  async function dispatch(response: http.ServerResponse, body: Buffer, mode: Access) {
    active++;
    exclusive = mode !== "pinned";
    try {
      await forward(internalPort, body, response);
      if (mode === "submission" && policy.postWriteDelayMs > 0) await delay(policy.postWriteDelayMs);
    } finally {
      active--;
      exclusive = false;
      drain();
    }
  }

  function drain(): void {
    while (!exclusive && active < policy.readConcurrency && queue.length) {
      const next = queue[0];
      // The head is a barrier even while its body is still uploading.
      if (!next.request || (active && next.request.mode !== "pinned")) return;
      queue.shift();
      clearTimeout(next.timer);
      if (next.response.destroyed || next.response.socket?.destroyed) continue;
      void dispatch(next.response, next.request.body, next.request.mode);
    }
  }

  return http.createServer({ headersTimeout: 10_000, requestTimeout: queueTimeoutMs }, (request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-methods", "POST, OPTIONS");
    response.setHeader("access-control-allow-headers", "*");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST, OPTIONS");
      fail(response, 405, "Expected an RPC POST");
      return;
    }
    if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) {
      fail(response, 503, "Local Anvil port unavailable");
      return;
    }
    if (queue.length >= maxQueued) {
      fail(response, 503, "Local RPC queue full");
      return;
    }

    // Reserve the position at arrival, even if another upload finishes first.
    const pending: Pending = {
      response,
      timer: setTimeout(() => {
        if (pending.request) fail(response, 503, "Local RPC queue timed out");
        else fail(response, 408, "Local RPC upload timed out");
        remove();
      }, queueTimeoutMs),
    };
    queue.push(pending);
    function remove() {
      const index = queue.indexOf(pending);
      if (index < 0) return;
      queue.splice(index, 1);
      clearTimeout(pending.timer);
      void drain();
    }
    response.once("close", remove);
    request.on("error", remove);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        fail(response, 413, "Local RPC request too large");
        remove();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => {
      if (response.writableEnded || response.destroyed) return;
      const body = Buffer.concat(chunks);
      pending.request = { body, mode: classify(body) };
      chunks.length = 0;
      void drain();
    });
  });
}
