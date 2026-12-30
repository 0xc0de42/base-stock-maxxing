import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import type { Result } from "@fusion/catalog-contracts";
import { createClient } from "@ponder/client";
import { createTestClient, http, publicActions } from "viem";
import * as schema from "../../packages/indexer/ponder.schema.js";
import type { ForkPin, LocalSource } from "../../packages/indexer/src/sources.js";
import { scopeId, type Deployment } from "./anvil.mjs";

export const host = "127.0.0.1";
export function requireOk<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}
export async function until(description: string, check: () => Promise<boolean> | boolean, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`Timeout waiting for ${description}`);
    await wait(25);
  }
}
async function freePort() {
  const server = createServer().listen(0, host);
  await once(server, "listening");
  const socket = server.address();
  assert.ok(socket && typeof socket === "object");
  server.close();
  await once(server, "close");
  return String(socket.port);
}

function supervise(child: ChildProcess, name: "Ponder" | "Fusion" | "Anvil") {
  let failure = "";
  child.once("error", (error) => {
    failure = error.message;
  });
  function capture(data: Buffer) {
    failure = (failure + data.toString()).slice(-32_768);
  }
  if (name !== "Anvil") {
    child.stderr?.on("data", capture);
    child.stdout?.on("data", capture);
  }
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  function alive() {
    if (!running())
      assert.fail(`${name} stopped: ${failure.replace(/postgres(?:ql)?:\/\/\S+/g, "[redacted]").slice(-2000)}`);
  }
  async function failedWith(code: string) {
    await until(name + " rejection", () => !running());
    assert.ok(child.exitCode && failure.includes(code), `Expected ${name} to reject with ${code}`);
  }
  async function stop() {
    if (!running()) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 6_000);
    try {
      await once(child, "exit");
    } finally {
      clearTimeout(timer);
    }
  }
  return { child, alive, stop, failedWith };
}

export function startAnvil(stateFile?: string) {
  const state = stateFile ? ["--state", stateFile, "--prune-history", "32"] : [];
  return launchAnvil(["--chain-id", "31337", ...state]);
}

// Only this helper selects a fork source. Tests may seed this disposable
// upstream before the pin, but cannot point the fork at an external node.
export async function startLoopbackFork(
  options: {
    genesisNumber?: number;
    pruneHistory?: boolean;
    prepare?: (upstream: string) => Promise<void>;
    stateFile?: string;
  } = {},
) {
  const upstream = await launchAnvil([
    "--chain-id",
    "8453",
    "--number",
    String(options.genesisNumber ?? 0),
    ...(options.pruneHistory ? ["--prune-history", "32"] : []),
  ]);
  try {
    const source = createTestClient({ mode: "anvil", transport: http(upstream.rpc, { retryCount: 0 }) }).extend(
      publicActions,
    );
    assert.equal(await source.getChainId(), 8453);
    await options.prepare?.(upstream.rpc);
    await source.mine({ blocks: 1 });
    const block = await source.getBlock({ blockTag: "latest" });
    const pin = { chainId: 8453, blockNumber: Number(block.number), blockHash: block.hash } as const;
    const args = [
      "--chain-id",
      "31337",
      "--accounts",
      "20",
      "--fork-url",
      upstream.rpc,
      "--fork-block-number",
      String(pin.blockNumber),
      "--no-storage-caching",
      "--prune-history",
      "32",
      ...(options.stateFile ? ["--state", options.stateFile] : []),
    ];
    let local = await launchAnvil(args);
    return {
      get rpc() {
        return local.rpc;
      },
      pin,
      async restart(beforeStart?: () => void) {
        assert.ok(options.stateFile);
        await local.stop();
        beforeStart?.();
        local = await launchAnvil(args);
      },
      stop: () => local.stop().finally(upstream.stop),
    };
  } catch (error) {
    await upstream.stop();
    throw error;
  }
}

async function launchAnvil(args: string[]) {
  // Ask Anvil to bind port zero. Only use the address reported by this
  // process, never a preexisting listener. Never log the startup banner.
  const child = spawn("anvil", ["--host", host, "--port", "0", ...args], {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const processHandle = supervise(child, "Anvil");
  const lines = createInterface({ input: child.stdout });
  let rpc: string | undefined;
  lines.on("line", (line) => {
    const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(line);
    if (match) rpc = `http://${host}:${match[1]}`;
  });
  try {
    await until("Anvil", () => {
      processHandle.alive();
      return rpc !== undefined;
    });
    assert.ok(rpc);
    return { ...processHandle, rpc };
  } catch (error) {
    await processHandle.stop();
    throw error;
  }
}

export async function startPonder(
  deployment: Deployment | LocalSource[],
  rpcUrl: string,
  databaseUrl: string,
  generationId: string,
  endBlock?: bigint,
  pin?: ForkPin,
  base?: { url: string; hours?: number },
) {
  const port = await freePort();
  const sqlUrl = `http://${host}:${port}/sql`;
  const namespace = "ponder_" + generationId;
  // Ponder loads .env.local and writes generated declarations in its cwd.
  // Copy only the test project's inputs, keeping dependencies in the workspace.
  await mkdir("test-results", { recursive: true });
  const project = await mkdtemp(resolve("test-results/indexer-"));
  const files = [
    "package.json",
    "tsconfig.json",
    "settings.ts",
    "anchor.ts",
    "ponder.config.ts",
    "ponder.schema.ts",
    "src",
  ];
  try {
    for (const file of files) await cp("packages/indexer/" + file, project + "/" + file, { recursive: true });
  } catch (error) {
    await rm(project, { recursive: true });
    throw error;
  }
  const env = {
    PATH: process.env.PATH,
    HOME: project,
    PORT: port,
    DATABASE_URL: databaseUrl,
    DATABASE_SCHEMA: namespace,
    CHAIN_SCOPE_ID: scopeId,
    INDEX_GENERATION_ID: generationId,
    PONDER_LOCAL_RPC_URL: rpcUrl,
    PONDER_LOCAL_PIN: pin && JSON.stringify(pin),
    CLANKER_INDEX_ENABLED: base && "1",
    CLANKER_BACKFILL_HOURS: base?.hours?.toString(),
    PONDER_BASE_RPC_URL: base?.url,
    ...(Array.isArray(deployment)
      ? { PONDER_LOCAL_SOURCES: JSON.stringify(deployment) }
      : {
          PONDER_FACTORY_ADDRESS: deployment.address,
          PONDER_FACTORY_BLOCK: String(deployment.anchor.blockNumber),
          PONDER_FACTORY_BLOCK_HASH: deployment.anchor.blockHash,
        }),
    PONDER_END_BLOCK: endBlock?.toString(),
  };
  const service = supervise(
    spawn(resolve("node_modules/.bin/ponder"), ["start", "--hostname", host], { cwd: project, env }),
    "Ponder",
  );
  const client = createClient(sqlUrl, { schema });
  const ready = async (expectedHash: string) => {
    let throughBlock: bigint | undefined;
    await until(
      "Ponder head " + expectedHash,
      async () => {
        service.alive();
        if (
          !(await fetch(new URL("/ready", sqlUrl)).then(
            (r) => r.ok,
            () => false,
          ))
        )
          return false;
        const head = (await client.db.select().from(schema.streamHead)).find((row) => row.streamId === "local");
        if (head?.throughHash !== expectedHash) return false;
        throughBlock = head.throughBlock;
        return true;
      },
      base ? 180_000 : 30_000,
    );
    assert.ok(throughBlock !== undefined);
    return { schema: namespace, scopeId, generationId, throughBlock, throughHash: expectedHash };
  };
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      await service.stop();
    } finally {
      await rm(project, { recursive: true });
    }
  }
  return { ...service, stop, client, sqlUrl, ready, generationId };
}
export type Ponder = Awaited<ReturnType<typeof startPonder>>;

type WorkerMode = "run" | "beforeCommit" | "afterCommit" | "expire" | "leased" | "renew";

export function startFusion(databaseUrl: string, sqlUrl: string, generationId: string, mode: WorkerMode = "run") {
  const service = supervise(
    spawn(process.execPath, ["--import", "tsx", "scripts/indexer/fusion.mts", mode], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        DATABASE_URL: databaseUrl,
        PONDER_SQL_URL: sqlUrl,
        INDEX_GENERATION_ID: generationId,
        CHAIN_SCOPE_ID: scopeId,
      },
    }),
    "Fusion",
  );
  const messages: string[] = [];
  service.child.on("message", (message: unknown) => {
    if (typeof message === "string") messages.push(message);
  });
  const received = async (message: string) => {
    await until("Fusion " + message, () => {
      service.alive();
      return messages.includes(message);
    });
  };
  async function crashed() {
    await until("injected Fusion crash", () => {
      if (service.child.exitCode === 73) return true;
      service.alive();
      return false;
    });
  }
  async function shutdown() {
    await service.stop();
    assert.equal(service.child.exitCode, 0, "Fusion should drain on shutdown");
  }
  return { ...service, received, crashed, shutdown, messages };
}
