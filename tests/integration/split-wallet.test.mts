import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Wallet } from "ethers";
import { z } from "zod";
import { ok } from "../../packages/catalog-contracts/src/result.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { anvilSettings } from "../../scripts/demo/anvil-settings.cts";
import { createLocalRpcQueue } from "../../scripts/demo/local-rpc.cts";
import { holdWalletGate } from "../../scripts/demo/wallet-gate.cts";
import { startWalletListener } from "../../scripts/demo/wallet-listener.cts";
import { checkBackendHealth, type ForkProfile } from "../../scripts/demo/wallet-transport.cts";

const host = "127.0.0.1";
const explorer = "https://explorer.ethui.dev";
const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const pin = { chainId: 8453, blockNumber: 1, blockHash: word(1) } as const;
const manifest = {
  schemaVersion: 1,
  issuanceModel: "clanker-vault",
  executionVersion: 5,
  chainId: 31337,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  deploymentBlock: 2,
  routePolicyVersion: 1,
  preview: address(4),
  contracts: { factory: address(1), implementation: address(2), executor: address(3) },
  fork: pin,
  receipts: [{ address: address(1), blockNumber: 2, blockHash: word(2), hash: word(3) }],
};
const read = { jsonrpc: "2.0", id: 1, method: "eth_chainId" };
const rpc = z.object({ id: z.union([z.number(), z.string()]), method: z.string(), params: z.array(z.unknown()) });
type Call = z.infer<typeof rpc>;

test("indexed fork launch requires an explicit fork profile and private queue", () => {
  const settings = {
    APP_ENV: "demo",
    BASE_FORK_UPSTREAM_RPC_URL: "https://archive.invalid",
    ANVIL_CACHE_ROOT: "/cache",
    ANVIL_ORIGIN_ID: "fixture",
    ANVIL_ACCOUNTS: "20",
    ANVIL_INTERNAL_PORT: "18567",
    ANVIL_TIMEOUT_MS: "1000",
    ANVIL_RETRIES: "0",
    ANVIL_RETRY_BACKOFF_MS: "1",
    ANVIL_STATE_INTERVAL_SECONDS: "1",
    ANVIL_PRUNE_HISTORY: "32",
    ANVIL_COMPUTE_UNITS_PER_SECOND: "40",
    DEMO_RPC_PORT: "8545",
    DEMO_SERIAL_RPC: "1",
    DEMO_RPC_POST_WRITE_DELAY_MS: "0",
    DEMO_RPC_READ_CONCURRENCY: "2",
    DEMO_BASE_PRECOMPILES: "1",
    DEMO_INDEXED_PRESET: "1",
    DEMO_ANVIL_HOST: host,
    RPC_URL: "http://127.0.0.1:8545",
    FUSION_BASE_FORK_FILE: "/demo/fork.json",
  };
  assert.equal(anvilSettings(settings).kind, "error");
  for (const APP_ENV of ["demo", "dev", "stage"]) {
    assert.equal(anvilSettings({ ...settings, APP_ENV }, "indexed-fork").kind, "ok");
  }
  for (const patch of [
    { APP_ENV: undefined },
    { APP_ENV: "prod" },
    { DEMO_SERIAL_RPC: "0" },
    { DEMO_ANVIL_HOST: "0.0.0.0" },
    { DEMO_RPC_PORT: "8546", RPC_URL: "http://127.0.0.1:8546" },
    { ANVIL_INTERNAL_PORT: "8546" },
  ])
    assert.equal(anvilSettings({ ...settings, ...patch }, "indexed-fork").kind, "error");
});

async function signed(chainId = 31337) {
  const account = Wallet.createRandom();
  const raw = await account.signTransaction({ chainId, to: account.address, gasLimit: 21000 });
  return { ...read, method: "eth_sendRawTransaction", params: [raw] };
}

function port(server: Server) {
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return addr.port;
}
function close(server: Server) {
  server.closeAllConnections();
  server.close();
}
async function socket(server: Server, file: string) {
  await mkdir(dirname(file), { recursive: true });
  await chmod(dirname(file), 0o750);
  server.listen(file);
  await once(server, "listening");
  await chmod(file, 0o660);
}
function post(url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(url, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function fixture(t: TestContext, initial = true, profile: ForkProfile = "stage") {
  const root = await mkdtemp(join(tmpdir(), "fusion-wallet-"));
  const files = {
    pin,
    pinFile: join(root, "fork.json"),
    deploymentFile: join(root, "indexed.json"),
    runtimeSocket: join(root, "runtime", "api.sock"),
  };
  await writeFile(files.pinFile, JSON.stringify(pin));
  await writeFile(files.deploymentFile, JSON.stringify(manifest));
  const expected = publicRuntime(pin, manifest);
  assert.equal(expected.kind, "ok");
  let runtime: unknown = expected.value;
  let online = initial;
  let checks = 0;
  const contacted = Promise.withResolvers<void>();
  const api = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/api/v1/runtime");
    assert.equal(req.headers.authorization, undefined);
    checks++;
    res.writeHead(online ? 200 : 503).end(JSON.stringify(runtime));
    contacted.resolve();
  });
  await socket(api, files.runtimeSocket);
  const calls: Call[] = [];
  const node = {
    chain: "0x7a69",
    instance: word(4),
    blockHash: word(1),
    anchor: word(2),
    code: "0x6000",
    receipt: word(3),
    probe: async () => {},
    handle: (_res: ServerResponse, _calls: Call[]): boolean => false,
  };
  function result(call: Call) {
    switch (call.method) {
      case "eth_chainId":
        return node.chain;
      case "anvil_metadata":
        return { chainId: 31337, instanceId: node.instance, forkedNetwork: { forkBlockNumber: 1 } };
      case "eth_getBlockByNumber":
        return { number: call.params[0], hash: call.params[0] === "0x1" ? node.blockHash : node.anchor };
      case "eth_getTransactionReceipt":
        return call.params[0] !== word(3)
          ? null
          : {
              status: "0x1",
              transactionHash: node.receipt,
              contractAddress: address(1),
              blockNumber: "0x2",
              blockHash: word(2),
            };
      case "eth_getCode":
        return node.code;
      case "eth_sendRawTransaction":
        return word(9);
      default:
        return null;
    }
  }
  const anvil = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed: unknown = JSON.parse(body);
    const batch = Array.isArray(parsed);
    const requests = z.array(rpc).parse(batch ? parsed : [parsed]);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.origin, undefined);
    if (requests.some((r) => r.method === "anvil_metadata")) await node.probe();
    else {
      calls.push(...requests);
      if (node.handle(res, requests)) return;
    }
    const replies = requests.map((call) => ({ jsonrpc: "2.0", id: call.id, result: result(call) }));
    res.end(JSON.stringify(batch ? replies.reverse() : replies[0]));
  });
  anvil.listen(0, host);
  await once(anvil, "listening");
  const queue = createLocalRpcQueue(port(anvil), { readConcurrency: 2, postWriteDelayMs: 0 });
  queue.server.listen(0, host);
  await once(queue.server, "listening");
  const privateRpc = "http://" + host + ":" + port(queue.server);
  const wallet = startWalletListener(files, queue, { host, port: 0 }, profile);
  t.after(async () => {
    for (const server of [wallet, queue.server, anvil, api]) close(server);
    await rm(root, { recursive: true, force: true });
  });
  const listening = once(wallet, "listening", { signal: AbortSignal.timeout(5000) });
  await contacted.promise;
  if (!initial) {
    assert.equal(wallet.listening, false);
    assert.equal((await post(privateRpc, { ...read, method: "anvil_nodeInfo", params: [] })).status, 200);
    assert.equal(wallet.listening, false);
    online = true;
  }
  await listening;
  const url = "http://" + host + ":" + port(wallet);
  return {
    api,
    files,
    node,
    calls,
    wallet,
    url,
    privateRpc,
    queue,
    checks: () => checks,
    ready: (value: boolean) => {
      online = value;
    },
    runtime: (value: unknown) => {
      runtime = value;
    },
    post: (body: unknown) => post(url, body),
  };
}

test("wallet waits for Fusion, closes on lost readiness, and recovers without stopping the private queue", async (t) => {
  const f = await fixture(t, false);
  assert.equal((await f.post(read)).status, 200);
  f.ready(false);
  const write = await signed();
  assert.equal((await f.post(write)).status, 503);
  assert.equal((await post(f.privateRpc, { ...read, params: [] })).status, 200);
  f.ready(true);
  await chmod(f.files.runtimeSocket, 0o666);
  assert.equal((await f.post(write)).status, 503);
  await new Promise<void>((resolve) => f.api.close(() => resolve()));
  assert.equal((await f.post(write)).status, 503);
  await socket(f.api, f.files.runtimeSocket);
  assert.equal((await f.post(read)).status, 200);
  assert.equal(f.calls.filter((c) => c.method === write.method).length, 0);
});

test("status probe uses the container-local health socket only and enforces its permissions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fusion-health-"));
  const file = join(root, "health", "api.sock");
  let status = "ok";
  const api = createServer((req, res) => {
    assert.equal(req.url, "/api/v1/health");
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify({ status, catalogProtocolVersion: 1 }));
  });
  t.after(async () => {
    close(api);
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await checkBackendHealth(file)).kind, "error");
  await socket(api, file);
  assert.equal((await checkBackendHealth(file)).kind, "ok");
  status = "unavailable";
  assert.equal((await checkBackendHealth(file)).kind, "error");
  status = "ok";
  await chmod(dirname(file), 0o755);
  assert.equal((await checkBackendHealth(file)).kind, "error");
});

test("restricted listener accepts explorer reads and one signed 31337 submission only", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const before = f.checks();
  const invalid = [
    [read, { ...write, id: 2 }],
    [write],
    [read, read],
    { ...write, params: ["0x00"] },
    { ...write, extra: false },
    await signed(8453),
    ...["eth_sendTransaction", "eth_sign", "eth_accounts", "anvil_reset", "anvil_nodeInfo", "evm_mine", "register"].map(
      (method) => ({ ...read, method }),
    ),
  ];
  for (const value of invalid) assert.equal((await f.post(value)).status, 400);
  const preflight = await fetch(f.url, { method: "OPTIONS", headers: { origin: explorer } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), explorer);
  assert.equal(preflight.headers.get("access-control-allow-headers"), "content-type");
  const denied = await post(f.url, read, { origin: "https://other.invalid" });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
  for (const path of [
    "/?x=1",
    "/api/v1/runtime",
    "/api/v1/assets/route-register",
    "/api/v1/approval-removal/" + word(5),
  ])
    assert.equal((await post(f.url + path, write)).status, 404);
  assert.equal((await post(f.url, read, { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.post("x".repeat(262_144))).status, 413);
  assert.equal(f.checks(), before);
  assert.equal(f.calls.length, 0);
  const batch = await post(
    f.url,
    [read, { ...read, id: "2", method: "eth_getTransactionReceipt", params: [word(8)] }],
    { origin: explorer, authorization: "Bearer unrelated", cookie: "private" },
  );
  assert.equal(batch.status, 200);
  assert.equal(batch.headers.get("access-control-allow-origin"), explorer);
  assert.deepEqual(await batch.json(), [
    { jsonrpc: "2.0", id: "2", result: null },
    { jsonrpc: "2.0", id: 1, result: "0x7a69" },
  ]);
  assert.equal((await f.post(write)).status, 200);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["eth_chainId", "eth_getTransactionReceipt", write.method],
  );
});

test("wallet rejects changed fork evidence even if runtime still responds 200", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  for (const [field, bad] of [
    ["chain", "0x2105"],
    ["chain", "31337"],
    ["instance", word(5)],
    ["blockHash", word(6)],
    ["anchor", word(7)],
    ["code", "0x"],
    ["receipt", word(8)],
  ] as const) {
    const prior = f.node[field];
    f.node[field] = bad;
    assert.equal((await f.post(write)).status, 503, field);
    f.node[field] = prior;
  }
  await writeFile(f.files.deploymentFile, JSON.stringify({ ...manifest, instance: word(9) }));
  assert.equal((await f.post(write)).status, 503);
  await writeFile(f.files.deploymentFile, JSON.stringify(manifest));
  await writeFile(f.files.pinFile, JSON.stringify({ ...pin, blockHash: word(9) }));
  assert.equal((await f.post(write)).status, 503);
  await writeFile(f.files.pinFile, JSON.stringify(pin));
  const next = { ...manifest, preview: address(5) };
  const replacement = publicRuntime(pin, next);
  assert.equal(replacement.kind, "ok");
  f.runtime({ ...replacement.value, generation: "0".repeat(64) });
  assert.equal((await f.post(write)).status, 503);
  f.runtime(replacement.value);
  await writeFile(f.files.deploymentFile, JSON.stringify(next));
  assert.equal((await f.post(write)).status, 503);
  assert.deepEqual(f.calls, []);
});

test("a pinned wallet read keeps both proofs and can overlap a slow private pinned read", async (t) => {
  const f = await fixture(t);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.node.handle = (res, calls) => {
    if (calls[0].method !== "eth_getCode") return false;
    reached.resolve();
    void release.promise.then(() => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x6000" })));
    return true;
  };
  const slow = post(f.privateRpc, { ...read, method: "eth_getCode", params: [address(1), "0x1"] });
  await reached.promise;
  try {
    const checks = f.checks();
    const block = { ...read, method: "eth_getBlockByNumber", params: ["0x2", false] };
    const response = await post(f.url, block, {}, AbortSignal.timeout(2000));
    assert.equal(response.status, 200);
    assert.equal(f.checks() - checks, 2);
  } finally {
    release.resolve();
    await slow;
  }
});

test("only explicit indexing lag may delay a read, never a signed submission", async (t) => {
  const f = await fixture(t);
  const unavailable = { status: "unavailable", code: "INDEXING" };
  const expected = publicRuntime(pin, manifest);
  assert.equal(expected.kind, "ok");
  f.runtime(unavailable);
  f.ready(false);
  const before = f.checks();
  assert.equal((await f.post(await signed())).status, 503);
  assert.equal(f.checks() - before, 1);
  const observed = once(f.api, "request");
  const pending = f.post(read);
  await observed;
  f.runtime(expected.value);
  f.ready(true);
  assert.equal((await pending).status, 200);
  assert.deepEqual(f.calls.map((call) => call.method), ["eth_chainId"]);
  assert.equal(f.checks() - before, 4);
});

test("a private mutation between admission and dispatch invalidates a queued transaction", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.node.probe = () => {
    reached.resolve();
    return release.promise;
  };
  f.node.handle = (_res, calls) => {
    if (calls[0].method === "anvil_reset") f.node.instance = word(5);
    return false;
  };
  const pending = f.post(write);
  await reached.promise;
  const uploaded = new Promise<void>((resolve) => f.queue.server.once("request", (req) => req.once("end", resolve)));
  const privateReset = post(f.privateRpc, { ...read, method: "anvil_reset", params: [] });
  await uploaded;
  release.resolve();
  assert.equal((await privateReset).status, 200);
  assert.equal((await pending).status, 503);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["anvil_reset"],
  );
});

test("upstream failures, redirects, oversized and mismatched replies do not trigger retransmission", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  for (const [status, respond] of [
    [429, (res: ServerResponse) => res.writeHead(429).end()],
    [502, (res: ServerResponse) => res.writeHead(307, { location: f.url }).end()],
    [502, (res: ServerResponse) => res.destroy()],
    [502, (res: ServerResponse) => res.end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: word(7) }))],
    [502, (res: ServerResponse) => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(8_000_001) }))],
  ] as const) {
    f.node.handle = (res) => {
      respond(res);
      return true;
    };
    const count = f.calls.length;
    assert.equal((await f.post(write)).status, status);
    assert.equal(f.calls.length, count + 1);
  }
});

test("the shared rolling budget counts batch members, excludes OPTIONS and reserves private capacity", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const batch = (size: number) => Array.from({ length: size }, (_, id) => ({ ...read, id }));
  const responses = await Promise.all(Array.from({ length: 7 }, () => f.post(batch(80))));
  assert(responses.every((r) => r.ok));
  assert.equal((await fetch(f.url, { method: "OPTIONS", headers: { origin: explorer } })).status, 204);
  assert.equal((await post(f.url, batch(40), { origin: explorer })).status, 200);
  const checks = f.checks();
  assert.equal((await f.post(read)).status, 429);
  assert.equal(f.checks(), checks);
  assert.equal(f.calls.length, 600);
  assert.equal((await post(f.privateRpc, { ...read, params: [] })).status, 200);
  t.mock.timers.tick(60_000);
  assert.equal((await f.post(read)).status, 200);
});

test("an idle dev fork admits a bounded confirmation burst and refills ten operations per second", async (t) => {
  // Freeze the clock before the token bucket records its first refill time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t, true, "dev");
  const batch = (size: number) => Array.from({ length: size }, (_, id) => ({ ...read, id }));
  t.mock.timers.tick(180_000);
  for (let i = 0; i < 12; i++) assert.equal((await f.post(batch(80))).status, 200);
  assert.equal((await f.post(batch(41))).status, 429);
  assert.equal((await f.post(batch(40))).status, 200);
  assert.equal((await f.post(read)).status, 429);
  t.mock.timers.tick(999);
  assert.equal((await f.post(batch(10))).status, 429);
  assert.equal((await f.post(batch(9))).status, 200);
  t.mock.timers.tick(1);
  assert.equal((await f.post(read)).status, 200);
  assert.equal((await f.post(read)).status, 429);
  assert.equal(f.calls.length, 1_010);
});

test("the thirteenth concurrent request fails before verification, private work still enters the queue", async (t) => {
  const f = await fixture(t);
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.node.probe = () => {
    first.resolve();
    return release.promise;
  };
  let count = 0;
  const all = Promise.withResolvers<void>();
  f.api.on("request", () => {
    if (++count === 12) all.resolve();
  });
  const calls = Array.from({ length: 12 }, () => f.post(read));
  await Promise.all([first.promise, all.promise]);
  assert.equal((await f.post(read)).status, 429);
  assert.equal(count, 12);
  const internal = post(f.privateRpc, { ...read, params: [] });
  release.resolve();
  assert.equal((await internal).status, 200);
  assert((await Promise.all(calls)).every((response) => response.ok));
});

const never = new AbortController().signal;
const paused = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]),
  error: z.strictObject({ code: z.literal(-32000), message: z.string().regex(/Nothing was submitted/) }),
});

async function held(rpcUrl: string) {
  const gate = await holdWalletGate(rpcUrl, never);
  assert(gate.kind === "ok");
  return gate.value;
}

async function reopened(f: Awaited<ReturnType<typeof fixture>>, write: unknown) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const reply: unknown = await (await f.post(write)).json();
    if (!paused.safeParse(reply).success) return assert.deepEqual(reply, { jsonrpc: "2.0", id: 1, result: word(9) });
    await delay(10);
  }
  assert.fail("Public submissions stayed paused");
}

/** Leaves one submission unanswered at the node. */
function stall(f: Awaited<ReturnType<typeof fixture>>, method: string) {
  const sent = Promise.withResolvers<() => void>();
  f.node.handle = (res, calls) => {
    if (calls[0].method !== method) return false;
    f.node.handle = () => false;
    sent.resolve(() => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: word(7) })));
    return true;
  };
  return sent.promise;
}

test("a held gate refuses public submissions only, until its last holder releases it", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const [first, second] = [await held(f.privateRpc), await held(f.privateRpc)];
  const refused = await post(f.url, { ...write, id: "w-1" }, { origin: explorer });
  assert.equal(refused.status, 200);
  assert.equal(refused.headers.get("access-control-allow-origin"), explorer);
  assert.equal(paused.parse(await refused.json()).id, "w-1");
  assert.equal(f.calls.length, 0);

  assert.equal((await f.post(read)).status, 200);
  assert.equal((await f.post([read, { ...read, id: 2 }])).status, 200);
  assert.equal((await post(f.privateRpc, write)).status, 200);
  assert.equal((await f.queue.enqueueWallet({ kind: "register" }, never, async () => ok("registered"))).kind, "ok");
  assert.equal(f.calls.filter((c) => c.method === write.method).length, 1);

  first.release();
  await once(first.signal, "abort", { signal: AbortSignal.timeout(5000) });
  await delay(50);
  paused.parse(await (await f.post(write)).json());
  second.release();
  await reopened(f, write);

  // A web page can reach a published development port, but its preflight does not allow this request.
  const preflight = await fetch(f.privateRpc + "/wallet-gate", { method: "OPTIONS", headers: { origin: "https://other.invalid" } });
  assert.equal(preflight.headers.get("access-control-allow-methods"), "POST, OPTIONS");
});

test("the gate is granted only after a submission in flight has settled, even if its wallet left", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const sent = stall(f, write.method);
  const cancel = new AbortController();
  const pending = post(f.url, write, {}, cancel.signal);
  const answer = await sent;
  cancel.abort();
  await assert.rejects(pending, /abort/i);

  let granted = false;
  const arrived = once(f.queue.server, "request");
  const waiting = held(f.privateRpc).then((gate) => {
    granted = true;
    return gate;
  });
  await arrived;
  paused.parse(await (await f.post(await signed())).json());
  await delay(100);
  assert.equal(granted, false);
  answer();
  const gate = await waiting;
  assert.equal(f.calls.filter((c) => c.method === write.method).length, 1);
  gate.release();
  await reopened(f, write);
});

test("a writer that stops or gives up while it waits leaves submissions open", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const sent = stall(f, write.method);
  const pending = f.post(write);
  const answer = await sent;
  assert.deepEqual(await holdWalletGate(f.privateRpc, never, 50), { kind: "error", error: "UNAVAILABLE" });
  const stop = new AbortController();
  const arrived = once(f.queue.server, "request");
  const waiting = holdWalletGate(f.privateRpc, stop.signal);
  await arrived;
  stop.abort();
  assert.deepEqual(await waiting, { kind: "error", error: "STOPPED" });
  assert.deepEqual(await holdWalletGate(f.privateRpc, stop.signal), { kind: "error", error: "STOPPED" });
  answer();
  assert.equal((await pending).status, 200);
  await reopened(f, write);
});

test("a writer killed by force reopens submissions", async (t) => {
  const f = await fixture(t);
  const write = await signed();
  const root = await mkdtemp(join(tmpdir(), "fusion-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "writer.cjs");
  await writeFile(
    script,
    `const { holdWalletGate } = require(${JSON.stringify(resolve("scripts/demo/wallet-gate.cts"))});
holdWalletGate(process.argv[2], new AbortController().signal).then(gate => console.log(gate.kind));`,
  );
  const writer = spawn(process.execPath, ["--import", pathToFileURL(resolve("scripts/register.mjs")).href, script, f.privateRpc], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => writer.kill("SIGKILL"));
  const [output] = await once(writer.stdout, "data", { signal: AbortSignal.timeout(20_000) });
  assert.equal(String(output), "ok\n");
  paused.parse(await (await f.post(write)).json());
  const ended = once(writer, "exit");
  writer.kill("SIGKILL");
  assert.deepEqual(await ended, [null, "SIGKILL"]);
  await reopened(f, write);
});

test("a stopping Anvil drops its holders, so its server closes and the writer learns of it", async (t) => {
  const f = await fixture(t);
  const gate = await held(f.privateRpc);
  assert.equal(gate.signal.aborted, false);
  const lost = once(gate.signal, "abort", { signal: AbortSignal.timeout(5000) });
  const closed = once(f.queue.server, "close", { signal: AbortSignal.timeout(5000) });
  f.queue.server.close();
  f.queue.walletGate.disconnect();
  await Promise.all([lost, closed]);
  assert.deepEqual(await holdWalletGate(f.privateRpc, never), { kind: "error", error: "UNAVAILABLE" });
});

test("disconnect after submission holds the barrier through the reply and never repeats the write", async (t) => {
  const f = await fixture(t);
  const sent = Promise.withResolvers<ServerResponse>();
  const write = await signed();
  f.node.handle = (res, calls) => {
    if (calls[0].method !== write.method) return false;
    sent.resolve(res);
    return true;
  };
  const cancel = new AbortController();
  const pending = post(f.url, write, {}, cancel.signal);
  const active = await sent.promise;
  const closed = once(f.wallet, "close");
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  const uploaded = new Promise<void>((resolve) => f.queue.server.once("request", (req) => req.once("end", resolve)));
  const next = post(f.privateRpc, { ...read, params: [] });
  await uploaded;
  assert.deepEqual(
    f.calls.map((c) => c.method),
    [write.method],
  );
  active.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: word(7) }));
  assert.equal((await next).status, 200);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    [write.method, read.method],
  );
  f.wallet.close();
  await closed;
});
