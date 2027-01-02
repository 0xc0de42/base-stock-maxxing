import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { err, none, ok, some, type Option, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import { FetchRequest, JsonRpcProvider } from "ethers";
import { z } from "zod";
import { indexIdentifier } from "../../packages/catalog-contracts/src/index-connections.js";
import {
  localVerifier,
  operation,
  verifierLeaseMs,
  type ForkOperation,
  type OperationReply,
  type VerifierReadiness,
} from "../../packages/catalog-contracts/src/fork-operations.js";
import { approvalRecord, stageApproval } from "./fork-ops-approval.cts";
import { listenUnix, type SocketError } from "../../packages/http/src/unix.js";
import { checkIdentity, verifierCapability, type OperationSettings } from "./fork-ops-identity.cts";
import { registrationSigner } from "./fork-ops-register.cts";
import type { LocalRpcQueue } from "./local-rpc.cts";
import type { WalletBinding, WalletFork } from "./wallet-fork.cts";
import { readWalletBody } from "./wallet-transport.cts";

const settings = z.object({
  APP_ENV: z.enum(["dev", "stage"]),
  CHAIN_SCOPE_ID: indexIdentifier,
  INDEX_GENERATION_ID: indexIdentifier,
  // Ponder owns the launch window. The signer verifies the supplied launch proof.
  CLANKER_BACKFILL_HOURS: z.never().optional(),
  STAGE_APPROVAL_REMOVAL: z.never().optional(),
});

function operationHandler(config: OperationSettings, queue: LocalRpcQueue, root: string) {
  const signer = registrationSigner(join(root, "operations"));
  const writes = new Map<string, Promise<OperationReply>>();
  let binding: Option<WalletBinding> = none();

  async function run(
    action: ForkOperation,
    port: number,
    signal: AbortSignal,
  ): Promise<Result<OperationReply, "FORK_UNAVAILABLE">> {
    const expected = action.kind === "register" ? action.evidence.fork : action.fork;
    if (
      !queue.server.listening ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      (binding.kind === "some" &&
        (binding.value.instance !== expected.instanceId ||
          binding.value.generation !== expected.runtimeGeneration ||
          binding.value.deploymentHash !== expected.deploymentHash))
    )
      return err("FORK_UNAVAILABLE" as const);
    const endpoint = new FetchRequest("http://127.0.0.1:" + port);
    endpoint.timeout = 5000;
    endpoint.setThrottleParams({ maxAttempts: 1 });
    const provider = new JsonRpcProvider(endpoint, 31337, { staticNetwork: true, cacheTimeout: -1 });
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    queue.server.once("close", stop);
    const disconnected = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(25_000)]);
    try {
      const current = await checkIdentity(config, expected, port, provider, disconnected);
      if (current.kind === "error") return current;
      binding = some({
        instance: expected.instanceId,
        generation: expected.runtimeGeneration,
        deploymentHash: expected.deploymentHash,
      });
      switch (action.kind) {
        case "approval": {
          const record = await approvalRecord(join(root, "approval"));
          if (record.kind === "error") return ok(record.error);
          const proof = await stageApproval(action.hash, record.value, current.value.runtime, port);
          return ok(proof.kind === "error" ? proof.error : { fork: expected, proof: proof.value });
        }
        case "readiness": {
          if (!(await signer.settled(provider))) return err("FORK_UNAVAILABLE" as const);
          const ready = await verifierCapability(provider, current.value, expected);
          if (ready.kind === "error") return ready;
          const observedAtMs = Date.now();
          return ok<VerifierReadiness>({
            binding: {
              fork: expected,
              implementation: "LocalClankerVaultExecution",
              policy: expected.policy ?? 1,
              verifier: localVerifier,
            },
            ...(expected.policy === 2 && (expected.profile === "dev" || expected.profile === "stage") ? { nonce: ready.value.nonce } : {}),
            observedAtMs,
            expiresAtMs: observedAtMs + verifierLeaseMs,
          });
        }
        case "register": {
          const { token, digest } = action.evidence;
          const status = await signer.register(config, current.value, action.evidence, provider, port, disconnected);
          return ok({ fork: expected, token, digest, status });
        }
      }
    } finally {
      queue.server.off("close", stop);
      provider.destroy();
    }
  }

  async function execute(action: ForkOperation, signal: AbortSignal): Promise<OperationReply> {
    const work = action.kind === "register" ? ({ kind: "register" } as const) : ({ kind: "verify" } as const);
    const result = await queue.enqueueWallet(work, signal, (port) => run(action, port, signal));
    if (result.kind === "ok") return result.value;
    if (action.kind !== "register") return "UNAVAILABLE";
    const { fork, token, digest } = action.evidence;
    const status: RouteStatus =
      result.error === "FORK_UNAVAILABLE"
        ? { status: "unavailable", reason: "WRONG_DEPLOYMENT" }
        : { status: "retry", reason: "BUSY", submission: "not_attempted" };
    return { fork, token, digest, status };
  }
  return (action: ForkOperation, signal: AbortSignal) => {
    if (action.kind !== "register") return execute(action, signal);
    const key = JSON.stringify(action.evidence);
    const active = writes.get(key);
    if (active) return active;
    const result = execute(action, signal).finally(() => writes.delete(key));
    writes.set(key, result);
    return result;
  };
}

function respond(res: ServerResponse, code: number, value: unknown = "UNAVAILABLE") {
  if (!res.destroyed && !res.writableEnded)
    res
      .writeHead(code, { "content-type": "application/json", "cache-control": "no-store", connection: "close" })
      .end(JSON.stringify(value));
}

export async function openForkOperations(
  wallet: WalletFork,
  queue: LocalRpcQueue,
  env: NodeJS.ProcessEnv,
  root = "/run/fusion/" + env.APP_ENV,
): Promise<Result<Server, SocketError | "INVALID_OPERATIONS_CONFIG">> {
  const parsed = settings.safeParse(env);
  if (!parsed.success) return err("INVALID_OPERATIONS_CONFIG");
  const config: OperationSettings = {
    ...wallet,
    profile: parsed.data.APP_ENV,
    scopeId: parsed.data.CHAIN_SCOPE_ID,
    generationId: parsed.data.INDEX_GENERATION_ID,
  };
  const handle = operationHandler(config, queue, root);
  let ready = false;
  let active = 0;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, async (req, res) => {
    if (
      !ready ||
      req.method !== "POST" ||
      req.url !== "/fork/operation" ||
      req.headers["content-type"] !== "application/json" ||
      req.headers.authorization !== undefined ||
      req.headers.origin !== undefined
    )
      return respond(res, 404);
    if (active >= 6) return respond(res, 429);
    active++;
    const cancel = new AbortController();
    res.once("close", () => cancel.abort());
    try {
      const body = await readWalletBody(req, 16_384);
      if (body.kind === "error") return respond(res, body.error === "BODY_TOO_LARGE" ? 413 : 400);
      const input = operation.safeParse(body.value.parsed);
      if (!input.success) return respond(res, 400);
      if (input.data.kind === "approval" && config.profile !== "stage") return respond(res, 404);
      const result = await handle(input.data, cancel.signal);
      respond(res, 200, result);
    } catch (cause) {
      console.error("Fork operation unavailable.", cause instanceof Error ? cause.name : "unknown");
      respond(res, 503);
    } finally {
      active--;
    }
  });
  const bound = await listenUnix(server, join(root, "operations", "fork.sock"));
  if (bound.kind === "error") return bound;
  ready = true;
  return ok(server);
}
