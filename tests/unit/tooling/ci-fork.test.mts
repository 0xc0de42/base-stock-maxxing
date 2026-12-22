import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "@fusion/catalog-contracts";
import { withDisposableForks, writeNativePin } from "../../../scripts/ci/base-fork.mts";
import { baseFork, parseBasePin } from "../../../packages/fusion-read/src/baseFork.js";
import pin from "../../../contracts/config/base-fork.json" with { type: "json" };
import { liveTapEvidence, publicEvidence, redactedDiagnostic } from "../../../scripts/ci/fork-evidence.mts";
import { nativeReadiness } from "../../../scripts/ci/native-readiness.mts";

const projects = ["fusion-ci-42-1-native", "fusion-ci-42-1-v6"];

test("live fork TAP evidence follows the reviewed inventory and rejects skipped cancelled or incomplete execution", () => {
  const names = ["router guard", "live fork routes", "vault issuance", "unavailable issuance"];
  const tap = ["TAP version 13", ...names.map((name, index) => `ok ${index + 1} - ${name}`), "1..4",
    "# tests 4", "# suites 0", "# pass 4", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"].join("\n");
  assert.deepEqual(liveTapEvidence(tap, names), {
    status: "passed", expected: 4, reported: 4, matched: 4,
    summary: { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
  });
  for (const changed of [
    tap.replace("ok 2 - live fork routes", "ok 2 - live fork routes # SKIP").replace("# pass 4", "# pass 3").replace("# skipped 0", "# skipped 1"),
    tap.replace("# pass 4", "# pass 3").replace("# cancelled 0", "# cancelled 1"),
    tap.replace("# pass 4", "# pass 3").replace("# fail 0", "# fail 1"),
    tap.replace("# todo 0", "# todo 1"),
    tap.replace("# tests 4", "# tests 2").replace("# pass 4", "# pass 2"),
    tap.replace("ok 2 - live fork routes", "ok 2 - private-provider-sentinel"),
    tap.replace("ok 2 - live fork routes", "ok 2 - router guard"),
    tap.replace("# skipped 0", ""), tap + "\n# tests 4",
  ]) {
    const evidence = liveTapEvidence(changed, names);
    assert.equal(evidence.status, "failed");
    assert(!JSON.stringify(evidence).includes("private-provider-sentinel"));
  }
  assert.equal(liveTapEvidence(tap, names.slice(0, 2)).status, "failed");
  assert.equal(liveTapEvidence(tap, []).status, "failed");
});

test("native fixture pin uses the runtime schema without changing the execution chain or reviewed block", t => {
  const directory = mkdtempSync(join(tmpdir(), "fusion-ci-native-pin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "base-pin.json");
  writeNativePin(file);
  const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(parseBasePin(saved), ok({
    chainId: pin.upstreamChainId, blockNumber: pin.blockNumber, blockHash: pin.blockHash,
  }));
  const execution = baseFork(file);
  assert.equal(execution.chainId, 31337);
  assert.deepEqual(execution, pin);
  assert.throws(() => writeNativePin(file), { code: "EEXIST" });
});

test("fork setup failure still removes both owned projects and preserves the failing phase", async () => {
  const removed: string[] = [];
  const failure = { phase: "setup", code: "LOCAL_FORK_READ_FAILED" };
  const result = await withDisposableForks(projects, async () => err(failure), project => {
    removed.push(project);
    return ok(true);
  });
  assert.deepEqual(result, { work: err(failure), cleanup: [] });
  assert.deepEqual(removed, [...projects].reverse());
});

test("unexpected fork failure and one cleanup error do not prevent the other project cleanup", async () => {
  const removed: string[] = [];
  const result = await withDisposableForks(projects, async () => {
    throw new Error("private provider detail");
  }, project => {
    removed.push(project);
    if (project.endsWith("-v6")) throw new Error("private Docker detail");
    return ok(true);
  });
  assert.deepEqual(removed, [...projects].reverse());
  assert.deepEqual(result, {
    work: err({ phase: "orchestration", code: "UNEXPECTED_FORK_FAILURE" }),
    cleanup: [{ phase: "cleanup", code: "PROJECT_CLEANUP_FAILED" }],
  });
  assert(!JSON.stringify(result).includes("private"));
});

test("fork lifecycle refuses a persistent staging project before setup or cleanup", async () => {
  let operations = 0;
  const result = await withDisposableForks(["fusion-staging", projects[1]], async () => {
    operations++;
    return ok(true);
  }, () => {
    operations++;
    return ok(true);
  });
  assert.equal(operations, 0);
  assert.deepEqual(result.work, err({ phase: "preflight", code: "INVALID_DISPOSABLE_PROJECT" }));
});

test("published fork evidence keeps only statuses and valid deduplicated receipt references", () => {
  const hash = "0x" + "11".repeat(32);
  const blockHash = "0x" + "22".repeat(32);
  const receipt = { hash, blockNumber: 68001381, blockHash, status: 1 };
  const source = {
    status: "passed", code: "https://provider.invalid/private",
    provider: { url: "https://provider.invalid/private", authorization: "secret-value" },
    stdout: "private raw RPC log",
    transactions: [
      { ...receipt, key: "secret-value", request: { authorization: "private" } },
      { ...receipt },
      { hash: "https://provider.invalid/private", block: 1 },
      { hash, block: -1 },
    ],
  };
  assert.deepEqual(publicEvidence(source), {
    status: "passed", receipts: [{ hash, block: 68001381, blockHash, status: 1 }],
  });
  assert.deepEqual(publicEvidence({ status: "silently-skipped", error: "private" }), {
    status: "unavailable", receipts: [],
  });
});

test("fork failure diagnostics redact full encoded URLs credentials and authorization values", () => {
  const username = "ci-user-secret";
  const password = "ci-password-secret";
  const key = "ci-path-secret-value";
  const query = "ci-query-secret-value";
  const upstream = "https://" + username + ":" + password + "@archive.example/v2/" + key + "?token=" + query;
  const basic = Buffer.from(username + ":" + password).toString("base64");
  const raw = [
    upstream, encodeURIComponent(upstream), upstream.replaceAll("/", "\\/"),
    "Authorization: Basic " + basic, "API key: " + key, "query token: " + query,
    "https://unrelated-provider.example/also-private",
    "AssertionError: expected exact fill",
  ].join("\n");
  const safe = redactedDiagnostic(raw, upstream).join("\n");
  for (const secret of [upstream, username, password, key, query, basic])
    assert(!safe.includes(secret) && !safe.includes(encodeURIComponent(secret)));
  assert(!safe.includes("https://"));
  assert(safe.includes("AssertionError: expected exact fill"));
});

const nativeConfig = {
  configured: true, venue: "clanker", localWalletRpc: "http://127.0.0.1:18545",
  manifest: { schemaVersion: 1, venue: "clanker", chainId: 31337, deploymentBlock: 68001375 },
};
const nativeHead = { number: "0x40da4df", hash: "0x" + "11".repeat(32) };
const rpcReply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
function readinessFetcher(responses: Response[], calls: { target: string; body?: string }[] = []): typeof fetch {
  return async (target, options) => {
    assert.equal(options?.redirect, "error");
    assert(options?.signal);
    calls.push({ target: String(target), ...(typeof options?.body === "string" ? { body: options.body } : {}) });
    const response = responses.shift();
    assert(response, "Unexpected readiness request");
    return response;
  };
}

test("native fixture readiness accepts a native manifest and checks canonical app reads", async () => {
  const calls: { target: string; body?: string }[] = [];
  const result = await nativeReadiness(readinessFetcher([
    Response.json(nativeConfig), rpcReply("0x7a69"), rpcReply(nativeHead), rpcReply(nativeHead),
  ], calls));
  assert.deepEqual(result, ok(true));
  assert.deepEqual(calls.map(call => call.target), [
    "http://127.0.0.1:3102/api/config", "http://127.0.0.1:18545",
    "http://127.0.0.1:18545", "http://127.0.0.1:3102/api/rpc",
  ]);
  assert.deepEqual(calls.slice(1).map(call => JSON.parse(call.body ?? "null")), [
    { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] },
    { jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: [nativeHead.number, false] },
  ]);
});

test("native fixture readiness rejects unconfigured index and different wallet selections before RPC", async () => {
  for (const config of [
    { ...nativeConfig, configured: false },
    { ...nativeConfig, venue: "index", manifest: { issuanceModel: "clanker-vault", chainId: 31337 } },
    { ...nativeConfig, localWalletRpc: "http://127.0.0.1:18546" },
  ]) {
    const calls: { target: string; body?: string }[] = [];
    assert.deepEqual(await nativeReadiness(readinessFetcher([Response.json(config)], calls)), err("NATIVE_CONFIG_INVALID"));
    assert.equal(calls.length, 1);
  }
});

test("native fixture readiness rejects wrong chains mismatched blocks and unavailable transports", async () => {
  assert.deepEqual(await nativeReadiness(readinessFetcher([
    Response.json(nativeConfig), rpcReply("0x2105"),
  ])), err("LOCAL_CHAIN_MISMATCH"));
  assert.deepEqual(await nativeReadiness(readinessFetcher([
    Response.json(nativeConfig), rpcReply("0x7a69"), rpcReply(nativeHead),
    rpcReply({ ...nativeHead, hash: "0x" + "22".repeat(32) }),
  ])), err("APP_BLOCK_MISMATCH"));
  const unavailable: typeof fetch = async () => { throw new Error("private transport details"); };
  assert.deepEqual(await nativeReadiness(unavailable), err("READINESS_UNAVAILABLE"));
});
