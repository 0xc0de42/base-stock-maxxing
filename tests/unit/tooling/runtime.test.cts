"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import http = require("node:http");
import net = require("node:net");
import {parseEnv} from "node:util";
import { spawn } from "node:child_process";
function portOf(server: net.Server): number {
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}
const root = path.resolve(__dirname, "../../..");
const fork = require("../../../contracts/config/base-fork.json");
function temp(t: test.TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fusion lifecycle "));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function child(
  t: test.TestContext,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv | undefined,
) {
  const processChild = spawn(
    process.execPath,
    [path.join(root, file), ...args],
    { cwd: temp(t), env: { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS,
      ...parseEnv(fs.readFileSync(path.join(root, "deploy/env/dev/anvil.env.example"), "utf8")),
      ...parseEnv(fs.readFileSync(path.join(root, ".env.example"), "utf8")),
      FUSION_BASE_FORK_FILE:path.join(root,"contracts/config/demo-pin.json"), ANVIL_CACHE_ROOT:temp(t), FUSION_IDENTITY_DIRECTORY:temp(t), ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  for (const stream of [processChild.stdout, processChild.stderr])
    stream.on("data", (data) => {
      output += data;
    });
  const timer = setTimeout(() => processChild.kill("SIGKILL"), 15000);
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
  }>((resolve, reject) => {
    processChild.on("error", reject);
    processChild.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });
  t.after(async () => {
    if (processChild.exitCode === null && processChild.signalCode === null)
      processChild.kill("SIGKILL");
    await done;
  });
  return { processChild, done };
}
async function upstream(
  t: test.TestContext,
  resultFor?: (method: string) => unknown,
) {
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { method, id } = JSON.parse(body);
    const result = resultFor
      ? resultFor(method)
      : method === "eth_chainId"
        ? "0x2105"
        : method === "eth_getBlockByNumber"
          ? { hash: fork.blockHash }
          : method === "eth_call" ? "0x" + "6".padStart(64, "0") : "0x1234";
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${portOf(server)}`;
}
test("Anvil preflight rejects wrong-chain responses without writing chain state", async (t) => {
  const state = temp(t),
    url = await upstream(t, () => "0x1");
  const result = await child(t, "scripts/demo/runtime.cts", ["anvil"], {
    DEMO_STATE_DIR: state,
    BASE_FORK_UPSTREAM_RPC_URL: url,
  }).done;
  assert.equal(result.code, 1);
  assert.match(result.output, /archive preflight failed/);
  assert.deepEqual(fs.readdirSync(state), []);
});
test("archive preflight rejects an RPC serving block headers and code without historical USDC state", async (t) => {
  const state = temp(t);
  const url = await upstream(t, method => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getBlockByNumber") return { hash: fork.blockHash };
    if (method === "eth_getCode") return "0x1234";
    return "0x";
  });
  const result = await child(t, "scripts/demo/runtime.cts", ["anvil"], {
    DEMO_STATE_DIR: state, BASE_FORK_UPSTREAM_RPC_URL: url,
  }).done;
  assert.equal(result.code, 1);
  assert.match(result.output, /archive preflight failed/);
  assert.deepEqual(fs.readdirSync(state), []);
});
test("Anvil launch reports missing executable and propagates a failed child exit", async (t) => {
  const directory = temp(t),
    url = await upstream(t);
  const env = {
    DEMO_STATE_DIR: directory,
    BASE_FORK_UPSTREAM_RPC_URL: url,
    PATH: directory,
  };
  const absent = await child(t, "scripts/demo/runtime.cts", ["anvil"], env)
    .done;
  assert.equal(absent.code, 1);
  assert.match(absent.output, /ANVIL_VERSION_UNAVAILABLE/);
  fs.writeFileSync(path.join(directory, "anvil"), "#!/bin/sh\n[ \"$1\" = --version ] && exit 0\nexit 7\n", {
    mode: 0o755,
  });
  const failed = await child(t, "scripts/demo/runtime.cts", ["anvil"], env)
    .done;
  assert.equal(failed.code, 7);
});
test("indexed preset bounds the states Anvil keeps and uses explicit checkpoint cadence and disk caching", async t => {
  const directory = temp(t), url = await upstream(t);
  const fixture = path.join(directory, "flags.cjs");
  fs.writeFileSync(fixture, `
    const args = process.argv.slice(2);
    const flag = args.indexOf("--state");
    if (flag < 0 || !args[flag+1].endsWith("/chain/state.json")) process.exit(2);
    const expected = require("node:fs").existsSync(args[flag+1]) ? "300" : "3600";
    if (args[args.indexOf("--state-interval")+1] !== expected || args.includes("--no-storage-caching") ||
        args[args.indexOf("--prune-history")+1] !== "64" || args.includes("--preserve-historical-states") || args.includes("--max-persisted-states")) process.exit(3);
  `);
  fs.writeFileSync(path.join(directory, "anvil"),
    `#!/bin/sh\n[ "$1" = --version ] && exit 0\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  const env = { DEMO_STATE_DIR: directory, BASE_FORK_UPSTREAM_RPC_URL: url, DEMO_INDEXED_PRESET: "1", PATH: directory };
  const start = (seconds: string) => child(t, "scripts/demo/runtime.cts", ["anvil"],
    { ...env, ANVIL_STATE_INTERVAL_SECONDS: seconds, ANVIL_PRUNE_HISTORY: "64" }).done;
  assert.equal((await start("3600")).code, 0);
  fs.writeFileSync(path.join(directory, "chain", "state.json"), "{}");
  fs.writeFileSync(path.join(directory, "bootstrap.json"), "{}");
  assert.equal((await start("300")).code, 0);
});
test("indexed preset rejects missing or invalid save intervals before touching Docker", async t => {
  for (const [name, value] of [
    ["ANVIL_POPULATION_STATE_INTERVAL_SECONDS", ""],
    ["ANVIL_POPULATION_STATE_INTERVAL_SECONDS", "-1"],
    ["ANVIL_STATE_INTERVAL_SECONDS", "0"],
    ["ANVIL_STATE_INTERVAL_SECONDS", "1.5"],
  ] as const) {
    const result = await child(t, "scripts/demo/preset.cts", ["start"], {
      FUSION_PRESET_PROJECT: "fusion-demo-indexed-invalid-" + process.pid,
      FORK_MODE: "fresh", PATH: temp(t), [name]: value,
    }).done;
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, new RegExp("Expected positive integer seconds for " + name));
  }
});
test("Anvil runtime forwards SIGTERM and waits for its child to exit", async (t) => {
  const directory = temp(t),
    url = await upstream(t),
    marker = path.join(directory, "stopped");
  // A real subprocess receives the signal; no upstream RPC or real Anvil is used.
  const entry = path.join(directory, "fake-anvil.cjs");
  fs.writeFileSync(
    entry,
    `process.on('SIGTERM',()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},'stopped');process.exit(0)});console.log('FIXTURE_READY');setInterval(()=>{},1000);`,
  );
  fs.writeFileSync(
    path.join(directory, "anvil"),
    `#!/bin/sh\n[ "$1" = --version ] && exit 0\nexec "${process.execPath}" "${entry}"\n`,
    { mode: 0o755 },
  );
  const running = child(t, "scripts/demo/runtime.cts", ["anvil"], {
    DEMO_STATE_DIR: directory,
    BASE_FORK_UPSTREAM_RPC_URL: url,
    PATH: directory,
  });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    running.processChild.stdout.on("data", (data) => {
      output += data;
      if (output.includes("FIXTURE_READY")) resolve();
    });
    running.done.then((result) =>
      reject(new Error(`Runtime exited before signal test: ${result.output}`)),
    );
  });
  running.processChild.kill("SIGTERM");
  const result = await running.done;
  assert.equal(result.code, 0, result.output);
  assert.equal(fs.readFileSync(marker, "utf8"), "stopped");
});
test("foreground demo refuses an occupied port without touching another running service", async (t) => {
  const state = temp(t),
    server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = String(portOf(server));
  const result = await child(t, "scripts/demo/demo-local.cts", ["start"], {
    DEMO_STATE_DIR: state,
    RPC_URL:"http://127.0.0.1:"+port, FRONTEND_URL:"http://127.0.0.1:"+port, PORT:port,
    DEMO_RPC_PORT: port,
    DEMO_APP_PORT: port,
  }).done;
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /EADDRINUSE/);
  assert(server.listening);
  assert.deepEqual(fs.readdirSync(state), []);
});

test("smoke command refuses to rotate the normal demo project", async t => {
  const result = await child(t, "scripts/demo/preset.cts", ["smoke"], {
    FUSION_PRESET_PROJECT: "fusion-demo-indexed", FORK_MODE: "fresh",
    DEMO_HISTORY: "3", DEMO_CURATED: "0",
  }).done;
  assert.equal(result.code, 1);
  assert.match(result.output, /Smoke requires a separate -smoke project/);
});
