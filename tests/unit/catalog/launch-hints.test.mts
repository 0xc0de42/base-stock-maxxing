import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { createLaunchHints, locateLaunch } from "../../../backend/src/assets/launchHints.ts";
import { deployments } from "../../../backend/src/catalog/indexer/events.ts";

const token = `0x${"ab".repeat(20)}` as const;
const txHash = `0x${"cd".repeat(32)}`;

function factoryOf(version: string) {
  const deployment = deployments.find(d => d.version === version);
  assert.ok(deployment);
  return deployment;
}
function row(version: string, address: string = token) {
  const { type, factory } = factoryOf(version);
  return { chain_id: 8453, contract_address: address, type, factory_address: factory, tx_hash: txHash };
}
/** Answers each request in turn and keeps the last answer for the rest. */
function provider(t: TestContext, ...answers: (() => Response)[]) {
  let next = 0;
  return t.mock.method(globalThis, "fetch", async () => answers[Math.min(next++, answers.length - 1)]());
}

test("a launch is located only for the requested token on a V0 or V1 factory", async t => {
  const page = (...data: unknown[]) => () => Response.json({ data });
  provider(t, page(row("v1")), page(row("v0")), page(row("v4")), page(row("v1", `0x${"ef".repeat(20)}`)),
    page({ ...row("v1"), tx_hash: "0x12" }), page());
  assert.deepEqual(await locateLaunch(token), ok(some({ factory: factoryOf("v1").factory, txHash })));
  assert.deepEqual(await locateLaunch(token), ok(some({ factory: factoryOf("v0").factory, txHash })));
  for (const _case of ["newer factory", "other token", "malformed hash", "no row"])
    assert.deepEqual(await locateLaunch(token), ok(none()), _case);
});

test("a launch lookup that can't be answered returns a typed error with its reason", async t => {
  const outage = new TypeError("fetch failed");
  provider(t,
    () => new Response("busy", { status: 503 }),
    () => new Response(null),
    () => new Response("x".repeat(1_000_001)),
    () => new Response("not JSON"),
    () => Response.json({ data: [row("v1"), row("v1")] }),
    () => { throw outage; });
  assert.deepEqual(await locateLaunch(token), err({ code: "HTTP_ERROR", status: 503 }));
  assert.deepEqual(await locateLaunch(token), err({ code: "INVALID_RESPONSE" }), "no body");
  assert.deepEqual(await locateLaunch(token), err({ code: "BODY_TOO_LARGE" }));
  assert.deepEqual(await locateLaunch(token), err({ code: "INVALID_RESPONSE" }), "malformed JSON");
  assert.deepEqual(await locateLaunch(token), err({ code: "INVALID_RESPONSE" }), "more rows than requested");
  assert.deepEqual(await locateLaunch(token), err({ code: "REQUEST_FAILED", cause: outage }));
});

test("launch hints keep an answer until it is forgotten, and reject and retry a failed lookup", async t => {
  const fetched = provider(t,
    () => new Response("busy", { status: 503 }),
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ data: [row("v1")] }),
    () => Response.json({ data: [] }));
  const hints = createLaunchHints();
  await assert.rejects(hints.lookup(token), { message: "Launch locator failed: HTTP_ERROR (503)" });
  await assert.rejects(hints.lookup(token), { message: "Launch locator failed: REQUEST_FAILED (fetch failed)" });
  const hint = { factory: factoryOf("v1").factory, txHash };
  assert.deepEqual(await hints.lookup(token), hint);
  assert.deepEqual(await hints.lookup(token), hint);
  assert.equal(fetched.mock.callCount(), 3);
  hints.forget(token);
  assert.equal(await hints.lookup(token), undefined);
  assert.equal(await hints.lookup(token), undefined);
  assert.equal(fetched.mock.callCount(), 4, "an unknown token is kept too");
});
