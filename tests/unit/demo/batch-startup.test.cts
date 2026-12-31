import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JsonRpcProvider } from "ethers";
import { ok } from "@fusion/catalog-contracts";
import { batchPaths } from "../../../scripts/demo/batch/journal";
import { runBatch } from "../../../scripts/demo/batch/driver";
import { STAGING_APP_ORIGIN } from "../../../scripts/demo/batch/endpoints";
import { createLocalRpcQueue } from "../../../scripts/demo/local-rpc.cts";
import { populateRequest } from "../../../scripts/demo/populate-request";

const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const hash = "0x" + "1".repeat(64);
const local = { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" };
const dev = { ...local, APP_ENV: "dev", FRONTEND_URL: "http://frontend:3000", WALLET_RPC_URL: "http://127.0.0.1:8546" };
const staging = { ...local, ENV: "STAGING", APP_ENV: "stage", FRONTEND_URL: STAGING_APP_ORIGIN,
  DEMO_WALLET_RPC_ORIGIN: "https://rpc-stg.example.com" };

/** A staging batch pauses public submissions on Anvil's private queue server before it starts anything. */
async function privateQueue(t: test.TestContext): Promise<string> {
  const { server } = createLocalRpcQueue(1, { postWriteDelayMs: 0, readConcurrency: 1 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

/** The arguments the batch driver really gives the bot, captured from a run without a chain. */
async function botArguments(t: test.TestContext, root: string, env: Record<string, string>): Promise<string[]> {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of ["ENV", "APP_ENV", "DEMO_WALLET_RPC_ORIGIN"]) delete process.env[key];
  Object.assign(process.env, env, env.ENV === "STAGING" && { RPC_URL: await privateQueue(t) });
  const provider = { getBlock: async () => ({ number: 100, hash }), send: async () => ({ instanceId: hash }) } as unknown as JsonRpcProvider;
  const calls: string[][] = [];
  await runBatch({ provider, root, sha, originals: 96, images: "/app/frontend/config/demo-images.json", curatedBundle: "curated.cjs", retryDelayMs: 0,
    now: () => new Date(), async topUp() { return { block: { number: 100, hash }, receipts: [], wallets: [] }; },
    async run(file, args) { if (file.endsWith("bot.cjs")) calls.push(args); return ok(undefined); },
    async manifest() { return { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" }; } });
  assert.equal(calls.length, 1, "the batch starts the bot once");
  return calls[0];
}

for (const [name, env, origin, wallet] of [
  ["local", local, local.FRONTEND_URL, local.RPC_URL],
  ["dev", dev, dev.FRONTEND_URL, dev.WALLET_RPC_URL],
  ["staging", staging, STAGING_APP_ORIGIN, staging.DEMO_WALLET_RPC_ORIGIN],
] as const) test(`the bot accepts the arguments the ${name} batch driver starts it with`, async t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-startup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const request = populateRequest(await botArguments(t, root, env), env);
  assert(request.kind === "ok", request.kind === "error" ? request.error.detail : "");
  assert(request.value.kind === "run");
  const { workflow, live, history, state, batch, images } = request.value;
  assert.deepEqual({ workflow, live, history, state, images }, { workflow: "seed", live: 0, history: 96,
    state: batchPaths(root, sha).population, images: "/app/frontend/config/demo-images.json" });
  assert.equal(request.value.origin.origin, origin);
  assert.equal(request.value.remoteWallet, wallet);
  assert(batch?.naming.kind === "release");
  assert.deepEqual([batch.naming.tag.sha, batch.since, batch.walletRpc], [sha, 100, wallet]);
});

const run = ["--run", "--state", "/demo/population", "--history", "96"];
const detail = (args: string[], env: Record<string, string> = local) => {
  const request = populateRequest(args, env);
  return request.kind === "error" ? request.error.detail : request.value.kind;
};

test("direct population refuses live launches before it contacts anything", () => {
  assert.match(detail([...run, "--seed"]), /--live-count 0/, "the default is continuous live launches");
  assert.match(detail([...run, "--seed", "--live-count", "2"]), /--live-count 0/);
  assert.equal(detail([...run, "--seed", "--live-count", "0"]), "run");
  const continuous = populateRequest(run, local);
  assert(continuous.kind === "ok" && continuous.value.kind === "run");
  assert.deepEqual([continuous.value.workflow, continuous.value.live], ["e2e", Infinity]);
});

test("the bot rejects incomplete batches, unknown flags and non-loopback endpoints", () => {
  const seed = [...run, "--seed", "--live-count", "0"];
  assert.match(detail([...seed, "--batch", sha]), /--since BLOCK/);
  assert.match(detail([...seed, "--since", "5"]), /--since BLOCK/);
  assert.match(detail([...run, "--batch", sha, "--since", "5"]), /--since BLOCK/, "a batch needs --seed");
  assert.match(detail([...seed, "--batch", "abc", "--since", "5"]), /INVALID_RELEASE_SHA/);
  assert.match(detail([...seed, "--batch", sha, "--since", "-5"]), /since|integer/i);
  assert.match(detail([...seed, "--batch", sha, "--since", "5"], { ...staging, APP_ENV: "dev" }), /BATCH_ENDPOINT_INVALID/);
  assert.match(detail([...seed, "--batch", sha, "--since", "5"], { ...dev, WALLET_RPC_URL: local.RPC_URL }), /BATCH_ENDPOINT_INVALID/);
  assert.match(detail([...seed, "--unknown"]), /unknown/i);
  assert.match(detail(["--run"]), /--state/);
  assert.match(detail(seed, { RPC_URL: local.RPC_URL }), /Missing demo URLs/);
  assert.match(detail(seed, { ...local, RPC_URL: "https://rpc.example.com" }), /loopback/);
  assert.match(detail(seed, { ...local, FRONTEND_URL: "not a url" }), /loopback/);
  assert.match(detail([...seed, "--history", "1"]), /integer from 2 to 1000/);
  assert.equal(detail(["--help"], {}), "help");
  assert.equal(detail([], {}), "preview");
});
