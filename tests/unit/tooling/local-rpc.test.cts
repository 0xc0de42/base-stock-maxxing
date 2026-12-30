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

async function fixture(t: test.TestContext, handle: (response: http.ServerResponse, body: string) => void,
  policy = { postWriteDelayMs: 0, readConcurrency: 1 }) {
  const received: string[] = [];
  const port = await listen(t, http.createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/");
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(body);
    handle(response, body);
  }));
  const proxy = createLocalRpcServer(port, policy);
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
  }, { postWriteDelayMs: 400, readConcurrency: 1 });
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

test("zero hold releases a pending receipt lookup without retrying the submission", async t => {
  const { post, received } = await fixture(t, (response, body) => {
    response.end(body === write ? "submitted" : "pending");
  });
  const receipt = JSON.stringify({ method: "eth_getTransactionReceipt", params: ["0x01"] });
  const start = performance.now();
  await (await post(write)).text();
  assert.equal(await (await post(receipt)).text(), "pending");
  assert(performance.now() - start < 350);
  assert.deepEqual(received, [write, receipt]);
});

const pinned = (id: number) => JSON.stringify({
  jsonrpc: "2.0", id, method: "eth_call", params: [{}, "0x1234"],
});

test("two pinned reads may finish in reverse order but never cross a write", {timeout: 4000}, async t => {
  const first = Promise.withResolvers<http.ServerResponse>();
  const second = Promise.withResolvers<http.ServerResponse>();
  const barrier = Promise.withResolvers<http.ServerResponse>();
  const { post, proxy, received } = await fixture(t, (response, body) => {
    if (body === pinned(1)) first.resolve(response);
    else if (body === pinned(2)) second.resolve(response);
    else if (body === write) barrier.resolve(response);
    else response.end(body);
  }, { postWriteDelayMs: 0, readConcurrency: 2 });
  const one = post(pinned(1)).then(r => r.text());
  const a = await first.promise;
  const two = post(pinned(2)).then(r => r.text());
  const b = await second.promise;
  const arrived = once(proxy, "request");
  const tx = post(write);
  await arrived;
  const after = post(pinned(3));
  b.end("two");
  assert.equal(await two, "two");
  assert.deepEqual(received, [pinned(1), pinned(2)]);
  a.end("one");
  assert.equal(await one, "one");
  (await barrier.promise).end("ok");
  await tx;
  assert.equal(await (await after).text(), pinned(3));
  assert.deepEqual(received, [pinned(1), pinned(2), write, pinned(3)]);
});

test("queue policy requires explicit bounded settings and accepts zero hold", async () => {
  const { anvilSettings } = await import("../../../scripts/demo/anvil-settings.cts");
  const { parseEnv } = await import("node:util");
  const { readFileSync } = await import("node:fs");
  const env = parseEnv(readFileSync(require.resolve("../../../deploy/env/dev/anvil.env.example"), "utf8"));
  env.BASE_FORK_UPSTREAM_RPC_URL = "https://archive.invalid";
  for (const invalid of [undefined, "", "-1", "1.2", "10001"]) {
    assert.equal(anvilSettings({ ...env, DEMO_RPC_POST_WRITE_DELAY_MS: invalid }).kind, "error");
  }
  for (const invalid of [undefined, "", "0", "17", "4x"]) {
    assert.equal(anvilSettings({ ...env, DEMO_RPC_READ_CONCURRENCY: invalid }).kind, "error");
  }
  assert.equal(anvilSettings({ ...env, DEMO_RPC_POST_WRITE_DELAY_MS: "0" }).kind, "ok");
});

test("ten readers respect the configured bound with block-hash references", { timeout: 5000 }, async t => {
  const calls = Array.from({ length: 10 }, (_, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "eth_getBalance",
      params: ["0x" + "1".repeat(40), { blockHash: "0x" + "a".repeat(64), requireCanonical: true }] }));
  for (const readConcurrency of [1, 2, 4, 8]) {
    let active = 0, peak = 0;
    // No read is answered before the bound is reached, however slowly the readers connect.
    const boundReached = Promise.withResolvers<void>();
    const { post, received } = await fixture(t, async (response, body) => {
      active++;
      peak = Math.max(peak, active);
      if (active === readConcurrency) boundReached.resolve();
      await boundReached.promise;
      // Leaves time for a read above the bound to show up.
      setTimeout(() => {
        active--;
        response.end(body);
      }, 30);
    }, { postWriteDelayMs: 0, readConcurrency });
    const replies = await Promise.all(calls.map(async body => (await post(body)).text()));
    assert.deepEqual(replies, calls);
    assert.equal(received.length, calls.length);
    assert.equal(peak, readConcurrency);
  }
});

test("mutable reads, mixed batches and mutations are exclusive barriers", async t => {
  const calls = [
    pinned(1), pinned(2).replace("0x1234", "pending"), pinned(3),
    pinned(4).replace("0x1234", "latest"), pinned(5),
    JSON.stringify({ method: "anvil_reset" }), pinned(6),
    JSON.stringify({ method: "evm_mine" }), pinned(7),
    JSON.stringify({ method: "evm_snapshot" }), pinned(8),
    JSON.stringify({ method: "unknown" }), pinned(9), `[${pinned(10)},${raw}]`, pinned(11),
  ];
  let active = 0, peak = 0;
  const { proxy, post, received } = await fixture(t, (response, body) => {
    active++;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      response.end(body);
    }, 10);
  }, { postWriteDelayMs: 0, readConcurrency: 4 });
  const replies: Promise<Response>[] = [];
  for (const body of calls) {
    const arrived = once(proxy, "request");
    replies.push(post(body));
    await arrived;
  }
  await Promise.all(replies);
  assert.deepEqual(received, calls);
  assert.equal(peak, 1);
});

test("disconnect during a submitted write never releases the barrier early", async t => {
  const submitted = Promise.withResolvers<http.ServerResponse>();
  const { post, proxy, url, received } = await fixture(t, (response, body) => {
    if (body === raw) submitted.resolve(response);
    else response.end("ok");
  }, { postWriteDelayMs: 0, readConcurrency: 4 });
  const closed = new Promise<void>(resolve => proxy.once("request", (_, res) => res.once("close", resolve)));
  const wallet = http.request(url, { method: "POST" });
  wallet.on("error", error => assert.match(error.message, /socket hang up/));
  wallet.end(raw);
  const pending = await submitted.promise;
  wallet.destroy();
  await closed;
  const uploaded = new Promise<void>(resolve => proxy.once("request", req => req.once("end", resolve)));
  const later = post(pinned(1));
  await uploaded;
  assert.deepEqual(received, [raw]);
  pending.end("submitted");
  assert.equal(await (await later).text(), "ok");
  assert.deepEqual(received, [raw, pinned(1)]);
});

test("backpressure rejects overflow and preserves all queued requests exactly once", {timeout: 10000}, async t => {
  const first = Promise.withResolvers<http.ServerResponse>();
  const { proxy, post, received } = await fixture(t, (res, body) => {
    if (body === read) first.resolve(res);
    else res.end("ok");
  });
  const active = post(read);
  const blocked = await first.promise;
  const pending: Promise<Response>[] = [];
  for (let i = 0; i < 128; i++) {
    const arrived = once(proxy, "request");
    pending.push(post(pinned(i)));
    await arrived;
  }
  const overflow = await post(write);
  assert.equal(overflow.status, 503);
  assert.match(await overflow.text(), /queue full/);
  blocked.end("ok");
  await active;
  await Promise.all(pending);
  assert.deepEqual(received, [read, ...Array.from({length: 128}, (_, i) => pinned(i))]);
});

test("only fully pinned log ranges may overlap a pinned call", {timeout: 4000}, async t => {
  const range = (toBlock: string) => JSON.stringify({
    jsonrpc: "2.0", id: 4, method: "eth_getLogs", params: [{fromBlock: "0x1", toBlock}],
  });
  const first = Promise.withResolvers<http.ServerResponse>();
  const { post, received } = await fixture(t, (response, body) => {
    if (body === pinned(1)) first.resolve(response);
    else response.end(body);
  }, {postWriteDelayMs: 0, readConcurrency: 2});
  const active = post(pinned(1));
  const barrier = await first.promise;
  assert.equal(await (await post(range("0x2"))).text(), range("0x2"));
  const later = post(range("latest"));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(received, [pinned(1), range("0x2")]);
  barrier.end("ok");
  await active;
  await later;
  assert.deepEqual(received, [pinned(1), range("0x2"), range("latest")]);
});
