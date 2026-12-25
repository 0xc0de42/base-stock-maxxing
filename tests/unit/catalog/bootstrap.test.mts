import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request, createServer, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { GATEWAY_SERVICE_PORT } from "../../../backend/src/config/constants.ts";

const SERVICE = "tests/unit/catalog/fixtures/service-process.mts";
const GATEWAY = "tests/unit/catalog/fixtures/gateway-process.mts";

/** Runs a script the way the services run, without this process's settings. */
function spawn(t: TestContext, script: string, env: Record<string, string> = {}) {
  const child = fork(script, {
    execArgv: ["--import", "./scripts/register.mjs"],
    env: { PATH: process.env.PATH, ...env },
    silent: true,
  });
  t.after(() => child.kill("SIGKILL"));
  assert(child.stdout && child.stderr);
  const output = Promise.all([text(child.stdout), text(child.stderr)]);
  /** The exit code and every log line, once the process has ended on its own. */
  async function ended() {
    const [code, signal] = child.exitCode === null ? await once(child, "exit") : [child.exitCode, null];
    const [stdout, stderr] = await output;
    const parse = (stream: string) =>
      stream
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    return { code, signal, stdout: parse(stdout), stderr: parse(stderr) };
  }
  return { child, ended };
}

async function message(child: ChildProcess): Promise<unknown> {
  const [value] = await once(child, "message");
  return value;
}

/** The port of a child that has just started to listen. */
async function listening(child: ChildProcess): Promise<number> {
  const address = await message(child);
  assert(address && typeof address === "object" && "port" in address && typeof address.port === "number");
  return address.port;
}

/** One request on its own connection, so that no idle connection delays the drain. */
function send(port: number, body?: unknown): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = request(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json" },
      },
      (response: IncomingMessage) => {
        text(response).then((received) => resolve({ status: response.statusCode, body: received }), reject);
      },
    );
    sent.on("error", reject);
    sent.end(body && JSON.stringify(body));
  });
}

/** Waits until the port refuses a connection. */
async function refused(port: number): Promise<void> {
  for (;;) {
    const outcome = await Promise.race([
      send(port).then(
        () => "answered",
        (error: NodeJS.ErrnoException) => error.code,
      ),
      new Promise((resolve) => setTimeout(resolve, 50, "waiting")),
    ]);
    if (outcome === "ECONNREFUSED") return;
  }
}

for (const [name, trigger, source, reason] of [
  ["an unhandled rejection", "reject", "unhandledRejection", "rejected in the background"],
  ["an uncaught exception", "throw", "uncaughtException", "thrown in a callback"],
]) {
  test(`${name} is logged, open requests finish, the service stops and the process exits 1`, async (t) => {
    const { child, ended } = spawn(t, SERVICE);
    const port = await listening(child);
    const open = send(port);
    assert.equal(await message(child), "held");
    child.send(trigger);
    await refused(port);
    child.send("respond");
    assert.deepEqual(await open, { status: 200, body: "done" });
    const { code, stdout, stderr } = await ended();
    assert.equal(code, 1);
    assert.deepEqual(
      stdout.map((line) => line.event),
      ["fixture.stopped"],
    );
    assert.equal(stderr.length, 1);
    const { time: _time, error, ...line } = stderr[0];
    assert.deepEqual(line, { level: "error", event: "process.fatal", source });
    assert.equal(error.message, reason);
    assert.match(error.stack, /service-process/);
  });
}

test("a signal exits 0 after the drain, and at the deadline when a request never ends", async (t) => {
  const idle = spawn(t, SERVICE);
  await listening(idle.child);
  idle.child.kill("SIGTERM");
  const clean = await idle.ended();
  assert.deepEqual([clean.code, clean.signal, clean.stderr], [0, null, []]);
  assert.deepEqual(
    clean.stdout.map((line) => line.event),
    ["fixture.stopped"],
  );

  const stuck = spawn(t, SERVICE, { TEST_SHUTDOWN_TIMEOUT_MS: "200" });
  const open = assert.rejects(send(await listening(stuck.child)));
  assert.equal(await message(stuck.child), "held");
  stuck.child.kill("SIGTERM");
  const late = await stuck.ended();
  assert.deepEqual([late.code, late.stdout, late.stderr], [0, [], []]);
  await open;
});

test("a defect during a signal's shutdown still exits 1, and the service stops once", async (t) => {
  const { child, ended } = spawn(t, SERVICE);
  const port = await listening(child);
  const open = send(port);
  assert.equal(await message(child), "held");
  child.kill("SIGTERM");
  await refused(port);
  child.send("throw");
  child.send("respond");
  assert.equal((await open).status, 200);
  const { code, stdout, stderr } = await ended();
  assert.equal(code, 1);
  assert.deepEqual(
    stdout.map((line) => line.event),
    ["fixture.stopped"],
  );
  assert.deepEqual(
    stderr.map((line) => line.event),
    ["process.fatal"],
  );
});

test("a port already in use is logged, the service stops and the process exits 1", async (t) => {
  const holder = createServer().listen(0, "127.0.0.1");
  await once(holder, "listening");
  t.after(() => holder.close());
  const address = holder.address();
  assert(address && typeof address !== "string");
  const { code, stdout, stderr } = await spawn(t, SERVICE, { TEST_PORT: String(address.port) }).ended();
  assert.equal(code, 1);
  assert.deepEqual(
    stdout.map((line) => line.event),
    ["fixture.stopped"],
  );
  assert.deepEqual(
    stderr.map((line) => line.event),
    ["catalog.listen.failed"],
  );
  assert.match(stderr[0].error.message, /EADDRINUSE/);
});

test("the gateway exits 1 with gateway.listen.failed when its service port is already in use", async (t) => {
  // Whoever holds the port, the gateway can't have it.
  const holder = createServer().listen(GATEWAY_SERVICE_PORT, "127.0.0.1");
  await Promise.race([once(holder, "listening"), once(holder, "error")]).catch((error: NodeJS.ErrnoException) =>
    assert.equal(error.code, "EADDRINUSE"),
  );
  t.after(() => holder.close());
  const { code, stderr } = await spawn(t, "backend/src/gateway/main.ts", {
    APP_ENV: "stage",
    PUBLIC_APP_ORIGIN: "https://stage.example.com",
    BACKEND_AUTH_MODE: "oidc",
    VERCEL_OWNER_ID: "team_test",
    VERCEL_PROJECT_ID: "prj_test",
    STAGE_DEPLOYMENT_IDS: "dpl_a",
  }).ended();
  assert.equal(code, 1);
  assert(stderr.length > 0);
  for (const line of stderr) assert.equal(line.event, "gateway.listen.failed");
  assert.match(stderr[0].error.message, /EADDRINUSE/);
});

test("when the index stop fails, its cause is logged and the process exits 1", async (t) => {
  const { child, ended } = spawn(t, SERVICE, { TEST_STOP: "fails" });
  await listening(child);
  child.kill("SIGTERM");
  const { code, stderr } = await ended();
  assert.equal(code, 1);
  assert.deepEqual(
    stderr.map((line) => line.event),
    ["catalog.shutdown.failed"],
  );
  assert.equal(stderr[0].error.message, "the index did not close");
});

test("a start that throws is logged by the error's name only and exits 1", async (t) => {
  const { code, stdout, stderr } = await spawn(t, SERVICE, { TEST_START: "throws" }).ended();
  assert.equal(code, 1);
  assert.deepEqual(stdout, []);
  const { time: _time, ...line } = stderr[0];
  assert.deepEqual([stderr.length, line], [1, { level: "error", event: "catalog.start.failed", name: "TypeError" }]);
});

test("a start that returns an unexpected error is logged by the error's name only and exits 1", async (t) => {
  const { code, stdout, stderr } = await spawn(t, SERVICE, { TEST_START: "unexpected" }).ended();
  assert.equal(code, 1);
  assert.deepEqual(stdout, []);
  const { time: _time, ...line } = stderr[0];
  assert.deepEqual([stderr.length, line], [1, { level: "error", event: "catalog.start.failed", name: "TypeError" }]);
});

test("the gateway drains on SIGTERM: it refuses new connections, answers the open request and exits 0", async (t) => {
  const { child, ended } = spawn(t, GATEWAY);
  const port = await listening(child);
  const read = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  const open = send(port, read);
  assert.equal(await message(child), "held");
  child.kill("SIGTERM");
  await refused(port);
  child.send("respond");
  const { status, body } = await open;
  assert.deepEqual([status, JSON.parse(body)], [200, { jsonrpc: "2.0", id: 1, result: "0x7a69" }]);
  const { code, signal, stderr } = await ended();
  assert.deepEqual([code, signal, stderr], [0, null, []]);
});

test("a gateway error with the headers already sent closes that connection, and the gateway keeps serving", async (t) => {
  const { child, ended } = spawn(t, GATEWAY);
  const port = await listening(child);
  const read = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  const broken = assert.rejects(send(port, read));
  assert.equal(await message(child), "held");
  child.send("break");
  await broken;
  const next = send(port, read);
  assert.equal(await message(child), "held");
  child.send("respond");
  assert.equal((await next).status, 200);
  child.kill("SIGTERM");
  const { code, stderr } = await ended();
  assert.equal(code, 0);
  assert.deepEqual(
    stderr.map((line) => [line.event, line.name]),
    [["gateway.upstream", "TypeError"]],
  );
});
