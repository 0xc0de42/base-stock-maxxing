import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { Transaction } from "ethers";
import { assertNever, err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { matchesResponse, parseReads, type RpcRequest } from "../../packages/fusion-read/src/readRpc";
import type { LocalRpcQueue } from "./local-rpc.cts";
import { verifyWalletFork, walletDeployment, type WalletBinding, type WalletFork } from "./wallet-fork.cts";
import { queuedRpc, readWalletBody, type ForkProfile } from "./wallet-transport.cts";

const explorer = "https://explorer.ethui.dev";
const signed = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.int(), z.string()]),
  method: z.literal("eth_sendRawTransaction"),
  params: z.tuple([z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/)]),
});
type SubmissionId = z.infer<typeof signed>["id"];
type WalletCall = RpcRequest & ({ kind: "read" } | { kind: "submit"; id: SubmissionId });

function parseWalletCall(input: unknown): Result<WalletCall, "INVALID_REQUEST"> {
  const write = signed.safeParse(input);
  if (!write.success) {
    const read = parseReads(input);
    return read.kind === "error" ? read : ok({ ...read.value, kind: "read" });
  }
  try {
    const raw = write.data.params[0];
    const tx = Transaction.from(raw);
    if (tx.chainId !== 31337n || !tx.isSigned() || !tx.from || tx.serialized !== raw.toLowerCase())
      return err("INVALID_REQUEST");
    const { id } = write.data;
    return ok({ kind: "submit", id, body: JSON.stringify(write.data), ids: new Set([id]), batch: false });
  } catch {
    return err("INVALID_REQUEST");
  }
}

function fail(res: ServerResponse, status: number) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { connection: "close" }).end(JSON.stringify({ code: "WALLET_RPC_REJECTED" }));
}

/** A regular JSON-RPC error, so that the wallet shows the reason and does not retry on its own. */
function pause(res: ServerResponse, id: SubmissionId) {
  if (res.destroyed || res.writableEnded) return;
  const message = "Demo data is being added. Nothing was submitted. Try again in a few minutes.";
  res.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
}

function reject(
  res: ServerResponse,
  error:
    "FORK_UNAVAILABLE" | "QUEUE_FULL" | "QUEUE_TIMEOUT" | "UPSTREAM_BUSY" | "UPSTREAM_TIMEOUT" | "UPSTREAM_UNAVAILABLE",
) {
  switch (error) {
    case "FORK_UNAVAILABLE":
      return fail(res, 503);
    case "QUEUE_FULL":
    case "UPSTREAM_BUSY":
      return fail(res, 429);
    case "QUEUE_TIMEOUT":
    case "UPSTREAM_TIMEOUT":
      return fail(res, 504);
    case "UPSTREAM_UNAVAILABLE":
      return fail(res, 502);
    default:
      return assertNever(error);
  }
}

async function preflight(fork: WalletFork, queue: LocalRpcQueue, signal: AbortSignal) {
  if (!queue.server.listening) return err("FORK_UNAVAILABLE" as const);
  const deployment = await walletDeployment(fork, signal);
  if (deployment.kind === "error") return deployment;
  return queue.enqueueWallet({ kind: "verify" }, signal, (port) => verifyWalletFork(port, deployment.value, signal));
}

async function forward(
  fork: WalletFork,
  queue: LocalRpcQueue,
  binding: WalletBinding,
  call: WalletCall,
  signal: AbortSignal,
) {
  const before = await preflight(fork, queue, signal);
  if (before.kind === "error") return before;
  if (!isDeepStrictEqual(before.value, binding)) return err("FORK_UNAVAILABLE" as const);
  return queue.enqueueWallet({ kind: "forward", body: call.body }, signal, async (port) => {
    const current = await walletDeployment(fork, signal);
    if (current.kind === "error") return current;
    const checked = await verifyWalletFork(port, current.value, signal);
    if (
      checked.kind === "error" ||
      !isDeepStrictEqual(checked.value, binding) ||
      signal.aborted ||
      !queue.server.listening
    )
      return err("FORK_UNAVAILABLE" as const);

    // Once sent, drain the submission even after its caller disconnects.
    const reply = await queuedRpc(port, call.body, call.kind === "submit" ? AbortSignal.timeout(60_000) : signal);
    if (reply.kind === "error") return reply;
    return matchesResponse(call, reply.value.parsed) ? ok(reply.value.body) : err("UPSTREAM_UNAVAILABLE" as const);
  });
}

/**
 * A submission counts as admitted until it has settled at the node, which can be after its caller
 * was answered or disconnected. A writer that closes the gate waits for exactly that.
 */
async function submit(queue: LocalRpcQueue, send: () => ReturnType<typeof forward>) {
  const settled = queue.walletGate.admit();
  if (settled.kind === "none") return err("PAUSED" as const);
  try {
    return await send();
  } finally {
    settled.value();
  }
}

function walletBudget(profile: ForkProfile): (count: number) => boolean {
  if (profile === "dev") {
    // One local review, approval, confirmation and settlement audit can exceed
    // 600 reads. Allow an idle fork to absorb that burst, then refill at 10/s.
    const capacity = 1_000;
    const millisPerOperation = 100;
    let available = capacity;
    let last = Date.now();
    return (count) => {
      const elapsed = Math.max(0, Date.now() - last);
      const refill = Math.floor(elapsed / millisPerOperation);
      last += refill * millisPerOperation;
      available = Math.min(capacity, available + refill);
      if (count > available) return false;
      available -= count;
      return true;
    };
  }

  const operations: number[] = [];
  return (count) => {
    const now = Date.now();
    while (operations.length && operations[0] <= now - 60_000) operations.shift();
    if (operations.length + count > 600) return false;
    for (let i = 0; i < count; i++) operations.push(now);
    return true;
  };
}

function walletListener(fork: WalletFork, queue: LocalRpcQueue, binding: WalletBinding, profile: ForkProfile): RequestListener {
  let inFlight = 0;
  const admit = walletBudget(profile);

  const serve: RequestListener = async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.headers.origin !== undefined && req.headers.origin !== explorer) return fail(res, 403);
    res.setHeader("access-control-allow-origin", explorer);
    if (req.url !== "/") return fail(res, 404);
    if (req.method === "OPTIONS") {
      res
        .writeHead(204, {
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "7200",
        })
        .end();
      return;
    }
    if (req.method !== "POST") return fail(res, 404);
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") return fail(res, 415);
    if (inFlight >= 12) return fail(res, 429);
    inFlight++;
    const cancel = new AbortController();
    const timer = setTimeout(() => {
      cancel.abort();
      if (res.writableEnded) res.destroy();
      else fail(res, 504);
    }, 25_000);
    // Count slow clients until their response flushes or the socket closes.
    res.once("close", () => {
      cancel.abort();
      clearTimeout(timer);
      inFlight--;
    });
    try {
      const input = await readWalletBody(req, 262_144);
      if (input.kind === "error") return fail(res, input.error === "BODY_TOO_LARGE" ? 413 : 400);
      const value = input.value.parsed;
      if (!admit(Array.isArray(value) ? Math.max(1, value.length) : 1)) return fail(res, 429);
      const call = parseWalletCall(value);
      if (call.kind === "error") return fail(res, 400);
      const request = call.value;
      const send = () => forward(fork, queue, binding, request, cancel.signal);
      if (request.kind === "submit") {
        const reply = await submit(queue, send);
        if (reply.kind === "error") return reply.error === "PAUSED" ? pause(res, request.id) : reject(res, reply.error);
        if (!cancel.signal.aborted) res.writeHead(200).end(reply.value);
        return;
      }
      const reply = await send();
      if (reply.kind === "error") return reject(res, reply.error);
      if (!cancel.signal.aborted) res.writeHead(200).end(reply.value);
    } catch (cause) {
      console.error("Unexpected wallet request failure.", cause instanceof Error ? cause.name : "unknown");
      fail(res, 502);
    }
  };
  return serve;
}

// The private server comes up first. Only the readiness probe is polled;
// neither reads nor signed payloads are retained for replay on recovery.
export function startWalletListener(
  fork: WalletFork,
  queue: LocalRpcQueue,
  address: { host: string; port: number },
  profile: ForkProfile = "stage",
): Server {
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 });
  const stop = new AbortController();
  async function open() {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
    const ready = await preflight(fork, queue, signal);
    if (stop.signal.aborted) return;
    if (ready.kind === "error") {
      setTimeout(probe, 1000).unref();
      return;
    }
    server.on("request", walletListener(fork, queue, ready.value, profile));
    server.listen({ ...address, signal: stop.signal });
  }
  function probe() {
    if (!stop.signal.aborted) open().catch(() => server.emit("error", new Error("WALLET_START_FAILED")));
  }
  server.once("close", () => stop.abort());
  queue.server.once("close", () => stop.abort());
  probe();
  return server;
}
