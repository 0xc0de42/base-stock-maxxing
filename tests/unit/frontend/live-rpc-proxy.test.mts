import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { createRpcProxy } from "../../../frontend/src/fusion/live/server/rpcProxy.ts";
import { localEnvironment, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

const call = { jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] };
const success = { jsonrpc: "2.0", id: 0, result: "0x7a69" };
const origin = "http://localhost:3000";
const directory = await mkdtemp(path.join(tmpdir(), "rpc-proxy-"));
const env: Record<string, string | undefined> & { FUSION_DEPLOYMENT_FILE: string } = {
  ...localEnvironment,
  FUSION_DEPLOYMENT_FILE: path.join(directory, "deployment.json"),
  PUBLIC_APP_ORIGIN: origin,
  FUSION_IDENTITY_ORIGIN: origin,
  RPC_REQUEST_TIMEOUT_MS: "3000",
};
const proxy = createRpcProxy(settingsFrom(env));

before(async () => {
  await writeFile(env.FUSION_DEPLOYMENT_FILE, JSON.stringify({
    schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 123,
    contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
  }));
});

after(() => rm(directory, { recursive: true, force: true }));

async function upstream(t: TestContext, respond: RequestListener) {
  const server = createServer(respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address === "object");
  env.RPC_URL = `http://127.0.0.1:${address.port}`;
}

function post(body: unknown, requestOrigin = origin, handler = proxy) {
  return handler(new Request(origin + "/api/rpc", {
    method: "POST", headers: { origin: requestOrigin, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

async function expectFailure(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.doesNotMatch(text, /private-key|127\.0\.0\.1/);
  assert.equal(JSON.parse(text).code, code);
}

async function expectRead(t: TestContext, body: unknown, forwarded: unknown, reply: unknown) {
  let received = "";
  await upstream(t, (request, response) => {
    request.setEncoding("utf8");
    request.on("data", chunk => { received += chunk; });
    request.on("end", () => response.end(JSON.stringify(reply)));
  });
  const result = await post(body);
  assert.deepEqual(JSON.parse(received), forwarded);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), reply);
}

test("invalid input, writes and mixed batches never reach the node", async t => {
  let calls = 0;
  await upstream(t, (_, response) => { calls++; response.end(JSON.stringify(success)); });
  const logs = { ...call, method: "eth_getLogs" };
  const address = "0x" + "1".repeat(40);
  for (const body of [
    "{", null, [], Array.from({ length: 81 }, (_, id) => ({ ...call, id })),
    { ...call, params: ["x".repeat(256 * 1024)] }, { ...call, params: {} }, [call, call],
    { ...call, method: "eth_sendTransaction" }, [call, { ...call, id: 1, method: "eth_sendRawTransaction" }],
    { ...call, method: "anvil_setBalance" }, { ...call, method: "txpool_content" },
    logs, { ...logs, params: [{ address, fromBlock: "0x1", toBlock: "latest" }] },
    { ...logs, params: [{ address, fromBlock: "0x0", toBlock: "0x2711" }] },
    { ...logs, params: [{ address, fromBlock: "0x2", toBlock: "0x1" }] },
  ]) await expectFailure(await post(body), 400, "INVALID_REQUEST");
  await expectFailure(await post(call, "https://unrelated.example"), 400, "INVALID_REQUEST");
  assert.equal(calls, 0);
});

test("bounded log reads forward only the validated RPC fields", async t => {
  const logs = {
    ...call, method: "eth_getLogs",
    params: [{ address: ["0x" + "1".repeat(40)], fromBlock: "0x0", toBlock: "0x2710" }],
  };
  await expectRead(t, { ...logs, extra: "ignored" }, logs, { ...success, result: [] });
});

test("out-of-order replies preserve pending receipts and simulation revert data", async t => {
  const batch = [
    { ...call, method: "eth_getTransactionReceipt", params: ["0x" + "1".repeat(64)] },
    { ...call, id: "simulate", method: "eth_call", params: [{ data: "0x" }, "latest"] },
  ];
  const replies = [
    { jsonrpc: "2.0", id: "simulate", error: { code: 3, message: "execution reverted", data: "0xdead" } },
    { jsonrpc: "2.0", id: 0, result: null },
  ];
  await expectRead(t, batch, batch, replies);
});

test("invalid JSON, malformed envelopes and mismatched batch members fail as 502", async t => {
  let payload = "private-key";
  await upstream(t, (_, response) => response.end(payload));
  await expectFailure(await post(call), 502, "RPC_UNAVAILABLE");
  for (const reply of [
    null, {}, [success], { ...success, jsonrpc: "1.0" }, { ...success, id: "0" },
    { ...success, error: { code: 3, message: "bad" } }, { jsonrpc: "2.0", id: 0 },
    { jsonrpc: "2.0", id: 0, error: { message: "missing code" } },
  ]) {
    payload = JSON.stringify(reply);
    await expectFailure(await post(call), 502, "RPC_UNAVAILABLE");
  }
  for (const reply of [[success], [success, success], [success, { ...success, id: 2 }]]) {
    payload = JSON.stringify(reply);
    await expectFailure(await post([call, { ...call, id: 1 }]), 502, "RPC_UNAVAILABLE");
  }
});

test("connection loss, upstream HTTP errors, throttling and timeouts retain distinct statuses", async t => {
  let status = 0;
  await upstream(t, (_, response) => {
    if (!status) response.destroy();
    else response.writeHead(status).end("private-key");
  });
  for (status of [0, 400, 500, 503]) await expectFailure(await post(call), 502, "RPC_UNAVAILABLE");
  status = 429;
  await expectFailure(await post(call), 429, "RPC_CAPACITY");
  status = 504;
  await expectFailure(await post(call), 504, "RPC_TIMEOUT");
  const file = env.FUSION_DEPLOYMENT_FILE;
  assert(file);
  env.FUSION_DEPLOYMENT_FILE = path.join(directory, "missing.json");
  await expectFailure(await post(call), 502, "RPC_UNAVAILABLE");
  env.FUSION_DEPLOYMENT_FILE = file;
  delete env.RPC_URL;
  await expectFailure(await post(call), 502, "RPC_UNAVAILABLE");
});

test("refused settings answer 502 and nothing is sent", async t => {
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json(success));
  for (const refused of [
    {}, { ...env, RPC_URL: "http://127.0.0.1:1", RPC_MAX_IN_FLIGHT: "private-key" }, { ...splitEnvironment, BACKEND_URL: undefined },
  ]) await expectFailure(await post(call, origin, createRpcProxy(settingsFrom(refused))), 502, "RPC_UNAVAILABLE");
  assert.equal(sent.mock.callCount(), 0);
});

test("a split deployment reads through the gateway and accepts only its own origin", async t => {
  const targets: string[] = [];
  t.mock.method(globalThis, "fetch", async (target: string | URL | Request, options?: RequestInit) => {
    targets.push(String(target));
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + splitEnvironment.BACKEND_SERVICE_TOKEN);
    assert.deepEqual(JSON.parse(String(options?.body)), call);
    return Response.json(success);
  });
  const split = createRpcProxy(settingsFrom(splitEnvironment));
  const response = await post(call, splitEnvironment.PUBLIC_APP_ORIGIN, split);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), success);
  await expectFailure(await post(call, "https://unrelated.example", split), 400, "INVALID_REQUEST");
  assert.deepEqual(targets, ["http://gateway:8080/api/v1/rpc"]);
});

test("the configured read budget counts every call of a batch", async t => {
  await upstream(t, (_, response) => response.end(JSON.stringify(success)));
  const limited = createRpcProxy(settingsFrom({ ...env, RPC_READS_PER_MINUTE: "1000" }));
  const batch = Array.from({ length: 80 }, (_, id) => ({ ...call, id }));
  for (let sent = 0; sent < 960; sent += 80)
    await expectFailure(await post(batch, origin, limited), 502, "RPC_UNAVAILABLE");
  await expectFailure(await post(batch, origin, limited), 429, "RPC_CAPACITY");
  assert.equal((await post(call, origin, limited)).status, 200);
});

test("a transport timeout before the proxy deadline also returns 504", async t => {
  env.RPC_URL = "http://127.0.0.1:1";
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
  });
  await expectFailure(await post(call), 504, "RPC_TIMEOUT");
});

test("a stalled node exhausts capacity, times out before or after headers and releases all slots",
  { timeout: 5000 }, async t => {
    env.RPC_REQUEST_TIMEOUT_MS = "500";
    t.after(() => { env.RPC_REQUEST_TIMEOUT_MS = "3000"; });
    let received = 0;
    let stalled = true;
    await upstream(t, (request, response) => {
      request.resume();
      received++;
      if (!stalled) response.end(JSON.stringify(success));
      else if (received % 2 === 0) response.write('{"jsonrpc":');
    });

    const results = await Promise.all(Array.from({ length: 13 }, () => post(call)));
    assert.equal(received, 12);
    assert.equal(results.filter(r => r.status === 429).length, 1);
    for (const result of results) {
      if (result.status === 429) await expectFailure(result, 429, "RPC_CAPACITY");
      else await expectFailure(result, 504, "RPC_TIMEOUT");
    }

    stalled = false;
    const recovered = await Promise.all(Array.from({ length: 12 }, () => post(call)));
    for (const response of recovered) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), success);
    }
  });
