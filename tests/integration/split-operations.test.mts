import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forkClient } from "../../backend/src/indexing/fork-client.js";
import type { ForkProfile, RegistrationEvidence } from "../../packages/catalog-contracts/src/fork-operations.js";
import { openForkOperations } from "../../scripts/demo/fork-ops.cts";
import { createLocalRpcQueue } from "../../scripts/demo/local-rpc.cts";

const hash = (character: string) => "0x" + character.repeat(64);
const address = (character: string) => "0x" + character.repeat(40);
const fork: ForkProfile = {
  profile: "dev",
  scopeId: "scope",
  generationId: "g1",
  chainId: 31337,
  runtimeGeneration: "1".repeat(64),
  pinNumber: 1,
  pinHash: hash("2"),
  instanceId: hash("3"),
  deploymentHash: hash("4"),
  factory: address("5"),
  executor: address("6"),
  headHash: hash("7"),
};
const evidence: RegistrationEvidence = {
  fork,
  token: address("8"),
  issuer: address("9"),
  positionId: "0",
  digest: hash("a"),
  expiresAtMs: Date.now() + 100_000,
  launch: {
    eventId: hash("b"),
    blockNumber: 1,
    blockHash: hash("2"),
    transactionHash: hash("c"),
    transactionIndex: 0,
    logIndex: 0,
  },
  route: { kind: "v3", tokens: [address("d"), address("8")], fees: [500] },
};
const env = { APP_ENV: "dev", CHAIN_SCOPE_ID: "scope", INDEX_GENERATION_ID: "g1" };

function post(socketPath: string, data: unknown, path = "/fork/operation", method = "POST") {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      { socketPath, method, path, agent: false, headers: { "content-type": "application/json" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(data));
  });
}

test("private fork operations require a safe mount, an indexed dev or stage environment and exact typed inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "socket-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wallet = {
    pin: { chainId: 8453 as const, blockNumber: 1, blockHash: fork.pinHash },
    pinFile: join(root, "pin"),
    deploymentFile: join(root, "manifest"),
    runtimeSocket: join(root, "runtime.sock"),
  };
  const queue = createLocalRpcQueue(0, { readConcurrency: 1, postWriteDelayMs: 0 });
  const client = forkClient("dev", root);
  assert.equal((await openForkOperations(wallet, queue, env, root)).kind, "error");
  assert.equal((await client.readiness(fork)).kind, "error");
  assert.deepEqual(await client.register(evidence), { status: "unavailable", reason: "REGISTRATION_DISABLED" });
  const directory = join(root, "operations");
  await mkdir(directory, { mode: 0o700 });
  assert.deepEqual(await openForkOperations(wallet, queue, env, root), { kind: "error", error: "UNSAFE_MOUNT" });
  await chmod(directory, 0o750);
  for (const bad of [
    { APP_ENV: "demo" },
    { APP_ENV: "prod" },
    { INDEX_GENERATION_ID: "" },
    { STAGE_APPROVAL_REMOVAL: "{}" },
    { CLANKER_BACKFILL_HOURS: "1" },
    { CLANKER_BACKFILL_HOURS: "169" },
  ]) {
    const result = await openForkOperations(wallet, queue, { ...env, ...bad }, root);
    if (result.kind === "ok") result.value.close();
    assert.deepEqual(result, { kind: "error", error: "INVALID_OPERATIONS_CONFIG" });
  }
  const opened = await openForkOperations(wallet, queue, env, root);
  assert.equal(opened.kind, "ok");
  t.after(() => {
    opened.value.close();
  });
  const socket = join(directory, "fork.sock");
  assert.deepEqual(await openForkOperations(wallet, queue, env, root), { kind: "error", error: "SOCKET_OCCUPIED" });
  const selection = { kind: "register", evidence };
  for (const input of [
    { jsonrpc: "2.0", method: "eth_sendTransaction", id: 1, params: [] },
    { kind: "readiness", fork, method: "eth_accounts" },
    { kind: "readiness", fork: { ...fork, chainId: 8453 } },
    { kind: "approval", fork, hash: hash("a"), sender: address("1") },
    [selection],
    ...[
      { url: "http://127.0.0.1:8545" },
      { signer: address("a") },
      { data: "0x" },
      { account: 16 },
      { to: address("a") },
      { route: { kind: "v4", pools: [] } },
      { positionId: "-1" },
    ].map((extra) => ({ kind: "register", evidence: { ...evidence, ...extra } })),
  ])
    assert.equal(await post(socket, input), 400);
  assert.equal(await post(socket, { kind: "approval", hash: hash("a"), fork: { ...fork, profile: "stage" } }), 404);
  for (const path of ["/", "/fork/operation?admin=true", "/api/v1/runtime", "/api/v1/assets/route-register"])
    assert.equal(await post(socket, selection, path), 404);
  assert.equal(await post(socket, selection, "/fork/operation", "PUT"), 404);
  assert.equal(await post(socket, "x".repeat(16_385)), 413);
  assert.equal((await client.readiness(fork)).kind, "error");
});

test("the Fusion client refuses wrong permissions, stale readiness and ambiguous registration replies without replay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "client-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "operations");
  const socket = join(directory, "fork.sock");
  await mkdir(directory);
  // The client requires this exact mode, which mkdir alone cannot guarantee under a stricter umask.
  await chmod(directory, 0o750);
  const client = forkClient("dev", root);
  let requests = 0;
  const listener = createServer((req, res) => {
    requests++;
    req.resume();
    if (requests === 1) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          binding: { fork, implementation: "LocalClankerVaultExecution", policy: 1, verifier: address("a") },
          observedAtMs: 1,
          expiresAtMs: 2,
        }),
      );
    } else if (requests === 2) res.destroy();
    else {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          fork,
          token: evidence.token,
          digest: hash("e"),
          status: { status: "ready", block: 4, hash: hash("f") },
        }),
      );
    }
  });
  t.after(() => {
    listener.close();
  });
  listener.listen(socket);
  await once(listener, "listening");
  await chmod(socket, 0o666);
  assert.equal((await client.readiness(fork)).kind, "error");
  assert.equal(requests, 0);
  await chmod(socket, 0o660);
  assert.equal((await client.readiness(fork)).kind, "error");
  assert.equal(requests, 1);
  assert.deepEqual(await client.register(evidence), { status: "retry", reason: "RPC_FAILURE" });
  assert.equal(requests, 2);
  assert.deepEqual(await client.register(evidence), { status: "retry", reason: "RPC_FAILURE" });
  assert.equal(requests, 3);
});
