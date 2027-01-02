import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { JsonRpcProvider, makeError } from "ethers";
import { failureExit, INTERRUPTED_EXIT, isInterruption } from "../../../scripts/demo/batch/interruption";
import { runStep } from "../../../scripts/demo/batch/step";

const coded = (message: string, fields: object, cause?: unknown) => Object.assign(new Error(message, { cause }), fields);

test("connection failures are interruptions, including those behind another error", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  server.close();
  await once(server, "close");
  const closed = "http://127.0.0.1:" + address.port;
  const refused = await fetch(closed).then(() => assert.fail("expected a refused connection"), (error: unknown) => error);
  // AbortSignal.timeout alone does not keep the Node 22 event loop alive.
  const timeout = AbortSignal.timeout(1);
  await assert.rejects(delay(1000, undefined, { signal: timeout }), { name: "AbortError" });
  const timedOut: unknown = timeout.reason;
  const rpc = new JsonRpcProvider(closed,31337, { staticNetwork: true });
  const unreachable = await rpc.getBlockNumber().then(() => assert.fail("expected a refused connection"), (error: unknown) => error);
  rpc.destroy();
  for (const error of [refused, timedOut, unreachable,
    coded("Index deployment not ready for population.", { code: "APP_CONFIG_INDEX_PENDING" }),
    makeError("server response 502", "SERVER_ERROR", { request: "" }),
    coded("The fork changed during review. Request a fresh quote.", { code: "SHARED_LIQUIDITY", simulationCode: "STALE_HASH" }),
    new Error("Chain snapshot changed. Refresh the quote."),
    new Error("FCMAG7 blocked: asset 0x1 unavailable.", { cause: refused }),
    new Error("Collection incomplete. Inspect the reported slots.", { cause: timedOut }),
  ]) assert.equal(failureExit(error), INTERRUPTED_EXIT, String(error));
});

test("a changed fork, a contradicted journal and a refused trade are final", () => {
  const assertion = (check: () => void) => {
    try { check(); } catch (error) { return error; }
    return assert.fail("expected an assertion failure");
  };
  for (const error of [
    assertion(() => assert.equal("0x1", "0x2", "Collection fork changed")),
    assertion(() => assert(false, "Completed seed changed")),
    assertion(() => assert(false, "Unconfirmed creation. Reconcile DA1B201.json")),
    assertion(() => assert.equal(1, 2)),
    new Error("FCMAG7-create needs reconciliation: CONFLICT"),
    new Error("FCMAG7-create needs reconciliation: PENDING"),
    new Error("The creator already has unjournaled launches. Restore the matching population journal."),
    coded("execution reverted", { code: "CALL_EXCEPTION", data: "0x08c379a0", revert: null }),
    new DOMException("This operation was aborted", "AbortError"),
    "fetch failed", undefined,
  ]) assert.equal(failureExit(error), 1, String(error));
  const loop = new Error("a");
  loop.cause = loop;
  assert.equal(isInterruption(loop), false);
});

test("a step reports how its runner ended", async t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-step-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "runner.cjs");
  writeFileSync(file, `
    const { failureExit, reportBlockFailure } = require(${JSON.stringify(resolve(__dirname, "../../../scripts/demo/batch/interruption.ts"))});
    const how = process.argv[2];
    if (how.startsWith("SIG")) process.kill(process.pid, how);
    else if (how.startsWith("APP_")) process.exitCode = reportBlockFailure({code: how, height: 10});
    else if (how !== "completes") process.exitCode = failureExit(new Error(how));
    setTimeout(() => {}, how.startsWith("SIG") ? 10_000 : 0);`);
  const step = (how: string, signal = new AbortController().signal) => runStep(file, [how], { signal });
  assert.deepEqual(await Promise.all(["completes", "Batch quote changed", "Completed seed changed", "SIGKILL", "SIGTERM"].map(how => step(how))), [
    { kind: "ok", value: undefined }, { kind: "error", error: "interrupted" }, { kind: "error", error: "failed" },
    { kind: "error", error: "interrupted" }, { kind: "error", error: "failed" }]);
  for (const code of ["APP_BLOCK_UNAVAILABLE", "APP_FORK_MISMATCH"])
    assert.deepEqual(await step(code), { kind: "error", error: code });
  assert.deepEqual(await step("completes", AbortSignal.abort()), { kind: "error", error: "stopped" });
});
