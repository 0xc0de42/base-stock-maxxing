import assert = require("node:assert/strict");
import http = require("node:http");
import test = require("node:test");
import { once } from "node:events";
import { createLocalRpcServer } from "../../../scripts/demo/local-rpc.cts";

async function listen(t: test.TestContext, server: http.Server) {
  assert.equal(server.listening, false);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function fixture(t: test.TestContext, handle: (response: http.ServerResponse, body: string) => void) {
  const received: string[] = [];
  const port = await listen(t, http.createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/");
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(body);
    handle(response, body);
  }));
  const proxy = createLocalRpcServer(port);
  const url = "http://127.0.0.1:" + await listen(t, proxy);
  const post = (body: string) => fetch(url, { method: "POST", body });
  return { proxy, url, post, received };
}

const read = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const write = '{"jsonrpc":"2.0","id":2,"method":"eth_sendTransaction","params":[{}]}';
const raw = '{"jsonrpc":"2.0","id":3,"method":"eth_sendRawTransaction","params":["0x00"]}';

test("preflight stays local and batch responses retain RPC errors, status and exact bytes", async t => {
  const result = '[{"id":1,"result":"0x7a69"},{"id":2,"error":{"code":-32000,"message":"reverted"}}]';
  const { url, received } = await fixture(t, response => {
    response.writeHead(400, { "content-type": "application/json" }).end(result);
  });
  const headers = { origin: "http://localhost:3000", "access-control-request-method": "POST",
    "access-control-request-headers": "content-type" };
  const options = await fetch(url, { method: "OPTIONS", headers });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  assert.match(options.headers.get("access-control-allow-methods") ?? "", /POST/);
  assert.equal(options.headers.get("access-control-allow-headers"), "*");
  assert.equal((await fetch(url)).status, 405);
  const batch = `[ ${read}, ${read.replace('"id":1', '"id":2')} ]`;
  const response = await fetch(url + "/ignored?host=example.invalid", { method: "POST", body: batch });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(await response.text(), result);
  assert.deepEqual(received, [batch]);
});

test("serializes through response end and skips a disconnected queued write", async t => {
  const first = Promise.withResolvers<http.ServerResponse>();
  const { post, proxy, received, url } = await fixture(t, (response, body) => {
    if (body === read) {
      response.write("first");
      first.resolve(response);
    } else response.end(body);
  });
  const reading = post(read).then(response => response.text());
  const active = await first.promise;
  const closed = new Promise<void>(resolve => proxy.once("request", (_, res) => res.once("close", resolve)));
  const arrived = once(proxy, "request");
  const wallet = http.request(url, { method: "POST" });
  wallet.on("error", error => assert.match(error.message, /socket hang up/));
  wallet.end(write);
  await arrived;
  wallet.destroy();
  await closed;
  const secondArrived = once(proxy, "request");
  const second = post("second");
  await secondArrived;
  const thirdArrived = once(proxy, "request");
  const third = post("third");
  await thirdArrived;
  assert.deepEqual(received, [read]);
  active.end(" done");
  assert.equal(await reading, "first done");
  assert.equal(await (await second).text(), "second");
  assert.equal(await (await third).text(), "third");
  assert.deepEqual(received, [read, "second", "third"]);
});

test("gives automining 400 ms after each direct or batched submission without polling", async t => {
  const times: number[] = [];
  const { post, received } = await fixture(t, response => {
    times.push(performance.now());
    response.end("{}");
  });
  const calls = [write, `[${read},${raw}]`, read];
  for (const body of calls) assert.equal(await (await post(body)).text(), "{}");
  assert.deepEqual(received, calls);
  assert(times[1] - times[0] >= 390);
  assert(times[2] - times[1] >= 390);
});

test("rejects oversized input and recovers from redirects and lost replies without retrying", async t => {
  const { post, received, url } = await fixture(t, (response, body) => {
    if (body === write) response.destroy();
    else if (body === raw) response.writeHead(307, { location: url + "/redirect" }).end();
    else response.end("ok");
  });
  assert.equal((await post("x".repeat(1024 * 1024 + 1))).status, 413);
  assert.equal((await post(write)).status, 502);
  assert.equal((await post(raw)).status, 502);
  assert.equal(await (await post(read)).text(), "ok");
  assert.deepEqual(received, [write, raw, read]);
});

test("an expired queued submission never reaches Anvil when the queue resumes", async t => {
  const first = Promise.withResolvers<http.ServerResponse>();
  const { post, proxy, received } = await fixture(t, (response, body) => {
    if (body === read) first.resolve(response);
    else response.end("ok");
  });
  const reading = post(read);
  const active = await first.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const uploaded = new Promise<void>(resolve => proxy.once("request", req => req.once("end", resolve)));
  const queued = post(write);
  await uploaded;
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  const expired = await queued;
  assert.equal(expired.status, 503);
  assert.match(await expired.text(), /queue timed out/);
  active.end("ok");
  await reading;
  assert.equal(await (await post("next")).text(), "ok");
  assert.deepEqual(received, [read, "next"]);
});
