import http = require("node:http");
import { setTimeout as delay } from "node:timers/promises";

const maxQueued = 128;
const maxBodyBytes = 1024 * 1024;
const queueTimeoutMs = 30_000;
const upstreamTimeoutMs = 60_000;

function submitsTransaction(body: Buffer): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    // Leave malformed JSON and its parse error to Anvil.
    return false;
  }
  const calls: unknown[] = Array.isArray(payload) ? payload : [payload];
  return calls.some(call => typeof call === "object" && call !== null && "method" in call
    && (call.method === "eth_sendTransaction" || call.method === "eth_sendRawTransaction"));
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
  body?: Buffer;
}

export function createLocalRpcServer(internalPort: number): http.Server {
  const queue: Pending[] = [];
  let busy = false;

  async function drain(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const next = queue[0];
        if (!next.body) return;
        queue.shift();
        clearTimeout(next.timer);
        if (next.response.destroyed || next.response.socket?.destroyed) continue;
        const write = submitsTransaction(next.body);
        await forward(internalPort, next.body, next.response);
        if (write) await delay(400);
      }
    } finally {
      busy = false;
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
        if (pending.body) fail(response, 503, "Local RPC queue timed out");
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
      pending.body = Buffer.concat(chunks);
      chunks.length = 0;
      void drain();
    });
  });
}
