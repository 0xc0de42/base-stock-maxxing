import assert from "node:assert/strict";
import test from "node:test";
import { err, ok } from "@fusion/catalog-contracts";
import { withDisposableForks } from "../../../scripts/ci/base-fork.mts";
import { publicEvidence, redactedDiagnostic } from "../../../scripts/ci/fork-evidence.mts";

const projects = ["fusion-ci-42-1-usdt", "fusion-demo-indexed-ci-42-1-smoke"];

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
    if (project.endsWith("-smoke")) throw new Error("private Docker detail");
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

test("fork cleanup refuses a smoke project from another run", async () => {
  const result = await withDisposableForks([projects[0], "fusion-demo-indexed-ci-42-2-smoke"],
    async () => assert.fail("unexpected setup"), () => assert.fail("unexpected cleanup"));
  assert.deepEqual(result.work, err({ phase: "preflight", code: "INVALID_DISPOSABLE_PROJECT" }));
});
